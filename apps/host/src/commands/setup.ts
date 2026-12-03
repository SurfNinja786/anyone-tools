import { isValidAddress } from "@anyone-tools/hosts-list";
import { posix } from "node:path";
import { DEFAULT_ALERT_SERVER } from "../alerts";
import { confirm, describeError, UsageError, type Command, type ParsedArgs } from "../cli";
import type { Ctx } from "../context";
import { withHostLock } from "../locks";
import { unsInstructions } from "../name/uns";
import { PATHS, STATE_LOCK } from "../paths";
import { Rollback } from "../rollback";
import { TEMPLATE_NAMES, writeTemplate, type TemplateName } from "../site/templates";
import { loadState, RESTART_BACKOFF_INITIAL_MS, updateState, type HostState } from "../state";
import { isNotFound, readTextIfExists, run } from "../sys";
import { applyAnonrc, blockPort, hasBlock, removeBlock, restoreAnonrc, unapplyAnonrc } from "../system/anonrc";
import { REFRESH_SETTLE_MS } from "../system/anon-control";
import { checkAnonVersion, detect } from "../system/detect";
import { choosePort, defaultSiteEnabled, existingSitePort, foreignNginxSite, installNginxSite, undoNginx } from "../system/nginx";
import { ANON_KEY_SHA256, ANON_TERMS_URL, ensureAnonRepo, installPackages, preseedTerms } from "../system/packages";
import { ANON_UNIT, foreignWatchdogUnits, installWatchdog, removeWatchdog, restartUnit, stopUnit, tryRestartUnit } from "../system/systemd";
import { TIMEOUTS } from "../system/timeouts";
import { VERSION } from "../version";
import { holdWatchdogLock, WATCHDOG_WAIT_NOTE } from "../watchdog";
import { enableAlerts } from "./alerts";
import { scanAndPublish } from "./publish";

/** Shown during setup and in docs/host/privacy.md (spec: "Privacy model"). */
export const PRIVACY_NOTE =
  ".anyone hides your server's location from visitors. It doesn't hide you from your VPS provider, and it can't protect you from what you put on the site.";
export const PRIVACY_TABLE = `  Hosting on   Hidden from visitors         Hidden from your hosting provider
  VPS          yes, the IP is not exposed   no, the provider knows its customer
  Home / Pi    yes, the IP is not exposed   yes, there is no third party`;
/**
 * Setup does not roll back on a signal: the undo steps run systemctl (async), while withLock's
 * handlers exit at once. Setup is safe to run again instead, and this says how to avoid the
 * interruption in the first place.
 */
export const TMUX_HINT =
  "Over SSH, run setup inside tmux or screen, so a dropped connection does not stop it half-way. " +
  "If it is interrupted anyway, run it again: setup is safe to repeat.";

const HOSTNAME_WAIT_MS = 2 * 60_000;
const HOSTNAME_POLL_MS = 2_000;
/** A hostname file is 63 bytes (56 + ".anyone" + newline). */
const HOSTNAME_MAX_BYTES = 256;
/** How long setup waits for a new site to become reachable. */
export const SITE_WAIT_MS = 5 * 60_000;
/**
 * The wait when the address was re-used (its keys were there before this run): the network's
 * directories may keep handing out the previous copy of the site's record (its descriptor) for
 * 10 to 15 minutes. Measured in E2E run 1: about 11 minutes, against 15 s for fresh keys. E2E run
 * 2 showed why it could take even longer: the local anon kept that stale copy and never fetched it
 * again. The wait now asks anon to re-fetch it (HSFETCH), so this upper bound should rarely matter.
 */
export const SITE_WAIT_KEPT_KEYS_MS = 15 * 60_000;
export const SITE_POLL_MS = 15_000;
/** At most one descriptor refresh (HSFETCH) per this long while setup waits. */
export const REFRESH_MIN_INTERVAL_MS = 60_000;
/** Printed when setup finds an existing address (keys kept by uninstall, restored, or a re-run). */
export const KEPT_KEYS_NOTE =
  "Re-using your existing address: the network may still hand out the old copy of your site's record, so it can take a few minutes; anyone-host refreshes the record while waiting.";
const DEFAULT_TITLE = "My .anyone site";

export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

/** The hostname file anon wrote, or null while it does not exist yet. Never followed through a link; at most 256 bytes. */
async function readHostname(ctx: Ctx): Promise<string | null> {
  try {
    return new TextDecoder().decode(await ctx.sys.readFileNoFollow(PATHS.hsHostname, { maxBytes: HOSTNAME_MAX_BYTES })).trim();
  } catch (e) {
    if (isNotFound(e)) return null;
    const code = (e as { code?: unknown }).code;
    throw new SetupError(
      `could not read ${PATHS.hsHostname} (${typeof code === "string" ? code : describeError(e)}): it must be a small regular file written by anon. ` +
        `Move it away and run setup again.`,
    );
  }
}

/** anon writes the hostname file shortly after it starts with the new HiddenServiceDir. */
async function waitForHostname(ctx: Ctx): Promise<string> {
  const start = ctx.monotonicNow();
  for (;;) {
    const address = await readHostname(ctx);
    if (address && isValidAddress(address)) return address;
    if (address) {
      throw new SetupError(`${PATHS.hsHostname} does not hold a valid .anyone address ("${address.slice(0, 80)}"); anon may be older than 0.4.10.2`);
    }
    if (ctx.monotonicNow() - start >= HOSTNAME_WAIT_MS) {
      throw new SetupError(`anon did not create ${PATHS.hsHostname} within 2 minutes. See why with: journalctl -u anon@default -n 50`);
    }
    await ctx.sleep(HOSTNAME_POLL_MS);
  }
}

/**
 * Publishing the descriptor takes a while; show progress, give up after 5 minutes, or 15 when the
 * address was re-used (`keptKeys`). Each poll is one probe, with the probe's own timeout. After a
 * failed poll (the first one included, at most once per REFRESH_MIN_INTERVAL_MS), anon is asked
 * to fetch the descriptor again; when it accepts, the next poll follows REFRESH_SETTLE_MS later
 * instead of SITE_POLL_MS.
 */
async function waitForSite(ctx: Ctx, address: string, keptKeys: boolean): Promise<boolean> {
  const waitMs = keptKeys ? SITE_WAIT_KEPT_KEYS_MS : SITE_WAIT_MS;
  const waitMin = waitMs / 60_000;
  ctx.io.out(
    keptKeys
      ? `    Waiting for your site to appear on the Anyone network (with a re-used address this can take up to ${waitMin} minutes)...`
      : `    Waiting for your site to appear on the Anyone network (usually 1 to 3 minutes, at most ${waitMin})...`,
  );
  const start = ctx.monotonicNow();
  let lastRefresh: number | null = null;
  let refreshFailShown = false;
  for (;;) {
    const p = await ctx.anyone.probe(address);
    if (p.up) {
      ctx.io.out(`    Reachable through the Anyone network (${p.detail}).`);
      return true;
    }
    const elapsed = ctx.monotonicNow() - start;
    if (elapsed + SITE_POLL_MS > waitMs) {
      ctx.io.out(
        keptKeys
          ? `    Not reachable yet after ${waitMin} minutes (${p.detail}). Your address was re-used, and the network may still be handing out the old copy of your site's record; check later with: sudo anyone-host status`
          : `    Not reachable yet after ${waitMin} minutes (${p.detail}). This happens on a slow network; check later with: sudo anyone-host status`,
      );
      return false;
    }
    ctx.io.out(`    still waiting (${Math.round(elapsed / 1000)} s): ${p.detail}`);
    const now = ctx.monotonicNow();
    if (lastRefresh === null || now - lastRefresh >= REFRESH_MIN_INTERVAL_MS) {
      lastRefresh = now;
      const r = await ctx.anyone.refreshDescriptor(address);
      if (r.ok) {
        ctx.io.out("    asked anon to fetch your site's record again");
        await ctx.sleep(REFRESH_SETTLE_MS);
        continue;
      }
      if (!refreshFailShown) {
        refreshFailShown = true;
        ctx.io.out(`    could not ask anon to fetch your site's record again (${r.detail}); waiting as usual`);
      }
    }
    await ctx.sleep(SITE_POLL_MS);
  }
}

/** Returns the folder to publish, or null when the owner will publish later. */
async function chooseContent(ctx: Ctx, args: ParsedArgs): Promise<string | null> {
  const ask = ctx.io.interactive && !args.yes;
  let choice: string = args.template ?? "personal";
  if (args.template === null && ask) {
    ctx.io.out("What should your site show?");
    ctx.io.out("  1) personal: a one-page personal site");
    ctx.io.out("  2) blog: a home page and one post");
    ctx.io.out("  3) links: a page of links");
    ctx.io.out("  4) a folder you already have");
    const a = ((await ctx.io.prompt("Choose 1-4 [1]: ")) ?? "").trim() || "1";
    choice = ({ "1": "personal", "2": "blog", "3": "links", "4": "folder" } as Record<string, string>)[a] ?? a;
  }
  if (choice === "folder") {
    const folder = ((await ctx.io.prompt("Folder path: ")) ?? "").trim();
    if (!folder) {
      ctx.io.out("No folder given. Publish one later with: sudo anyone-host publish <folder>");
      return null;
    }
    return posix.resolve(ctx.cwd, folder);
  }
  if (!(TEMPLATE_NAMES as readonly string[]).includes(choice)) {
    ctx.io.out(`"${choice.slice(0, 50)}" is not one of the choices. Publish later with: sudo anyone-host publish <folder>`);
    return null;
  }
  const dir = PATHS.siteSource;
  if ((await ctx.sys.exists(dir)) && (await ctx.sys.readdir(dir)).length > 0) {
    ctx.io.out(`${dir} already has files; publishing them as they are.`);
    return dir;
  }
  const title = ask ? ((await ctx.io.prompt(`Site title [${DEFAULT_TITLE}]: `)) ?? "").trim() || DEFAULT_TITLE : DEFAULT_TITLE;
  await writeTemplate(ctx.sys, choice as TemplateName, title, dir);
  ctx.io.out(`Created the ${choice} template in ${dir}. Edit the files there, then run: sudo anyone-host publish ${dir}`);
  return dir;
}

export interface SetupOptions {
  /** The pinned apt key hash; tests pass the hash of their own key. */
  anonKeySha256: string;
}

/**
 * Undo for a setup that never finished (B1): whatever an earlier, interrupted run left is ours to
 * remove too, so this removes our block rather than restoring a "previous" file that may already
 * hold it. An anonrc that is nothing but our block was created by us: it goes, and anon is stopped,
 * so anon-generator does not start it again at boot (B9). Returns false when there was no block. Otherwise anon is restarted when this run
 * restarted it, or try-restarted (only if running) in case an interrupted run did.
 */
async function removeOurAnonBlock(ctx: Ctx, restartedThisRun: boolean): Promise<boolean> {
  const text = await readTextIfExists(ctx.sys, PATHS.anonrc);
  if (text === null || !hasBlock(text)) return false; // nothing of ours: not reported as rolled back
  // Only when nothing else is left AND there is no backup (applyAnonrc backs up any existing
  // file, even an empty one) did we create the file; otherwise it is written back without the block.
  if (removeBlock(text) === "" && !(await ctx.sys.exists(PATHS.anonrcBackup))) {
    await ctx.sys.rm(PATHS.anonrc);
    await stopUnit(ctx.sys, ANON_UNIT);
    return true;
  }
  await unapplyAnonrc(ctx.sys);
  await (restartedThisRun ? restartUnit(ctx.sys, ANON_UNIT) : tryRestartUnit(ctx.sys, ANON_UNIT));
  return true;
}

/**
 * Configures anon, nginx, the hidden service, the watchdog and the state, holding WATCHDOG_LOCK
 * so no watchdog run restarts anon or nginx meanwhile. Asks nothing (B3): `disableDefault` was
 * answered before. Returns the saved state, and whether the address existed before this run
 * (`keptKeys`), or null after a failure (rolled back and reported).
 *
 * Never rolled back: the packages, `systemctl enable anon`, and the hidden-service keys anon
 * creates. The keys ARE the address: a re-run (or a later setup) reuses them and gets the same
 * address, and deleting them is uninstall's job, after two confirmations.
 */
async function configure(
  ctx: Ctx,
  before: HostState,
  disableDefault: boolean,
  step: (s: string) => void,
): Promise<{ state: HostState; keptKeys: boolean } | null> {
  const { sys } = ctx;
  const rb = new Rollback();
  /** setup never finished: an interrupted run may have left any of the steps below behind. */
  const unfinished = before.address === null;
  const stateExisted = await sys.exists(PATHS.stateFile);
  const timerExisted = await sys.exists(PATHS.watchdogTimer);
  let restartedAnon = false;

  /** Turns the stock default site back on and clears the flag (or drops a state file this run created). */
  const restoreDefaultSite = async () => {
    if ((await sys.exists(PATHS.nginxDefaultAvailable)) && !(await sys.exists(PATHS.nginxDefaultEnabled))) {
      await sys.symlink(PATHS.nginxDefaultAvailable, PATHS.nginxDefaultEnabled);
    }
    if (stateExisted) await updateState(sys, (f) => ({ ...f, disabledDefaultSite: false }));
    else await withHostLock(sys, STATE_LOCK, () => sys.rm(PATHS.stateFile));
  };

  try {
    step("3/6 Configuring anon and nginx");
    if (unfinished && timerExisted && (await foreignWatchdogUnits(sys)).length === 0) rb.add("watchdog timer", () => removeWatchdog(sys));
    if (unfinished && before.disabledDefaultSite) rb.add("nginx default site", restoreDefaultSite);
    // An interrupted run's port (in our anonrc block or nginx site) before probing: our own nginx holds it.
    const leftover = blockPort((await readTextIfExists(sys, PATHS.anonrc)) ?? "") ?? (await existingSitePort(sys));
    const port = await choosePort(before.port ?? leftover, (p) => ctx.net.tcpReachable("127.0.0.1", p, 500));

    if (unfinished) rb.add("anon config", () => removeOurAnonBlock(ctx, restartedAnon));
    const anon = await applyAnonrc(sys, port);
    for (const w of anon.warnings) ctx.io.out(`    Note: ${w}`);
    if (!unfinished && anon.changed) {
      rb.add("anon config", async () => {
        await restoreAnonrc(sys, anon.previous);
        if (anon.previous === null) await stopUnit(sys, ANON_UNIT);
        else if (restartedAnon) await restartUnit(sys, ANON_UNIT); // so the running anon drops our changed hidden service
      });
    }

    if (unfinished && (await foreignNginxSite(sys)) === null) {
      rb.add("nginx site", () => undoNginx(sys, { previousConfig: null, createdLink: true, disabledDefault: false }));
    }
    const ng = await installNginxSite(sys, port, {
      disableDefault,
      // B2: recorded before the link goes, so a run killed right after still knows to restore it.
      beforeDisableDefault: async () => {
        await updateState(sys, (f) => ({ ...f, disabledDefaultSite: true }));
        rb.add("nginx default site", restoreDefaultSite);
      },
    });
    if (!unfinished) rb.add("nginx site", () => undoNginx(sys, ng));

    step("4/6 Starting anon and creating your .anyone address");
    // Keys kept by uninstall, restored from a backup, or left by an earlier run: the same address.
    const keptKeys = await readHostname(ctx).then((a) => a !== null && isValidAddress(a), () => false);
    await run(sys, "systemctl", ["enable", "anon"], { timeoutMs: TIMEOUTS.systemctlChange });
    restartedAnon = true; // set first: a restart that times out may still have happened
    await restartUnit(sys, ANON_UNIT);
    const address = await waitForHostname(ctx);
    ctx.io.out(`    Your address: ${address}`);
    if (keptKeys) ctx.io.out(`    ${KEPT_KEYS_NOTE}`);

    step("5/6 Installing the watchdog (checks your site every 10 minutes)");
    if (!timerExisted) rb.add("watchdog timer", () => removeWatchdog(sys)); // never one that was already there
    await installWatchdog(sys);

    // B5: the backoff starts now, so the first watchdog runs do not restart a site that is still publishing.
    const now = sys.now();
    const state = await updateState(sys, (fresh) => ({
      ...fresh,
      port,
      address,
      disabledDefaultSite: fresh.disabledDefaultSite || ng.disabledDefault,
      lastRestartAt: now,
      restartBackoffMs: RESTART_BACKOFF_INITIAL_MS,
    }));
    return { state, keptKeys };
  } catch (e) {
    ctx.io.err(`Setup failed: ${describeError(e)}`);
    const undone = await rb.run((m) => ctx.io.err(`    ${m}`));
    ctx.io.err(`${undone.length ? `Rolled back: ${undone.join(", ")}.` : "Nothing to roll back."} Packages stay installed. Running setup again is safe.`);
    return null;
  }
}

export function makeSetupCommand(opts: SetupOptions = { anonKeySha256: ANON_KEY_SHA256 }): Command {
  return async (ctx, args) => {
    // ---- checks that must pass before anything changes ----
    if (args.template !== null && !(TEMPLATE_NAMES as readonly string[]).includes(args.template)) {
      throw new UsageError(`unknown template "${args.template.slice(0, 50)}": choose personal, blog or links`);
    }
    const platform = await detect(ctx.sys, { arch: ctx.arch, uid: ctx.uid }); // root first, then the release
    const before = await loadState(ctx.sys); // a corrupt state file stops setup here
    const step = (s: string) => ctx.io.out(`\n${s}`);

    ctx.io.out(`anyone-host ${VERSION} on ${platform.pretty} (${platform.arch})`);
    ctx.io.out("");
    ctx.io.out(PRIVACY_NOTE);
    ctx.io.out(PRIVACY_TABLE);
    ctx.io.out("");
    ctx.io.out("Setup installs anon (as a client only, never a relay) and nginx, adds your site's hidden service, and starts a watchdog.");
    ctx.io.out(TMUX_HINT);
    if (!(await confirm(ctx.io, "Continue?", { yes: args.yes }))) {
      ctx.io.out("Nothing was changed.");
      return 1;
    }
    ctx.io.out(`anon is Anyone's software. Installing it means accepting the Anyone terms: ${ANON_TERMS_URL}`);
    // Only the explicit flag or a typed answer accepts legal terms: never --yes.
    const accepted = args.acceptTerms || (await confirm(ctx.io, "Do you accept the Anyone terms?", { yes: false, hint: "pass --accept-anyone-terms" }));
    if (!accepted) {
      ctx.io.err("Setup stopped: anon cannot be installed without accepting the terms. Nothing was changed.");
      return 1;
    }

    // ---- packages (they stay installed even if a later step fails) ----
    step("1/6 Adding Anyone's package repository");
    await ensureAnonRepo(ctx.sys, ctx.net, platform.codename, opts.anonKeySha256, {
      sleep: ctx.sleep,
      log: (line) => ctx.io.out(`    ${line}`),
    });
    await preseedTerms(ctx.sys);
    step("2/6 Installing anon and nginx (this can take a few minutes)");
    await installPackages(ctx.sys, { sleep: ctx.sleep });
    ctx.io.out(`    anon ${await checkAnonVersion(ctx.sys)}`);

    // B3: the last question before any change to anon or nginx, and before the watchdog lock.
    let disableDefault = false;
    if (await defaultSiteEnabled(ctx.sys)) {
      ctx.io.out("    nginx's default welcome page listens publicly on port 80. Your .anyone site does not need it.");
      disableDefault = await confirm(ctx.io, "    Turn off nginx's default site?", { yes: args.yes });
    }

    // ---- configuration (rolled back on failure), with no watchdog run in between ----
    const configured = await holdWatchdogLock(
      ctx.sys,
      () => ctx.io.out(`    ${WATCHDOG_WAIT_NOTE}`),
      () => configure(ctx, before, disableDefault, step),
    );
    if (!configured) return 1;
    const { state, keptKeys } = configured;
    const address = state.address!;

    // ---- content and extras (failures here are reported; the host itself is set up) ----
    step("6/6 Your site");
    await waitForSite(ctx, address, keptKeys);
    try {
      const dir = await chooseContent(ctx, args);
      if (dir && !(await scanAndPublish(ctx, dir, args.force))) {
        ctx.io.out(`Fix what is listed above, then run: sudo anyone-host publish ${dir}`);
      }
    } catch (e) {
      ctx.io.err(`Publishing did not work: ${describeError(e)}`);
      ctx.io.err("Fix that, then run: sudo anyone-host publish <folder>");
    }
    if (state.alerts.enabled) {
      ctx.io.out(`Alerts are already on (${state.alerts.server}). Turn them off with: sudo anyone-host alerts off`);
    } else if (ctx.io.interactive && !args.yes) {
      ctx.io.out("");
      ctx.io.out("Optional: get a phone alert (through ntfy) if your site stays down.");
      try {
        await enableAlerts(ctx, DEFAULT_ALERT_SERVER, false);
      } catch (e) {
        ctx.io.err(`Turning alerts on did not work: ${describeError(e)}`);
        ctx.io.err("Try again later with: sudo anyone-host alerts on");
      }
    } else {
      ctx.io.out("Alerts are off. Turn them on later with: sudo anyone-host alerts on");
    }

    ctx.io.out("");
    ctx.io.out("Done. Your site's address is:");
    ctx.io.out(`  http://${address}`);
    ctx.io.out("Open it in a browser connected to the Anyone network (for example with AnyoneVPN).");
    ctx.io.out("");
    ctx.io.out(unsInstructions(address));
    ctx.io.out("Then run: sudo anyone-host name <your-name>.anyone");
    ctx.io.out("");
    ctx.io.out("Back up your site keys now. They ARE your address: sudo anyone-host backup-keys /root/anyone-site-keys.tar");
    return 0;
  };
}

export const setupCommand = makeSetupCommand();
