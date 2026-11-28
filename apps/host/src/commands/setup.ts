import { isValidAddress } from "@anyone-tools/hosts-list";
import { posix } from "node:path";
import { DEFAULT_ALERT_SERVER } from "../alerts";
import { confirm, describeError, UsageError, type Command, type ParsedArgs } from "../cli";
import type { Ctx } from "../context";
import { unsInstructions } from "../name/uns";
import { PATHS } from "../paths";
import { Rollback } from "../rollback";
import { TEMPLATE_NAMES, writeTemplate, type TemplateName } from "../site/templates";
import { loadState, updateState, type HostState } from "../state";
import { readTextIfExists, run } from "../sys";
import { applyAnonrc, restoreAnonrc } from "../system/anonrc";
import { checkAnonVersion, detect } from "../system/detect";
import { choosePort, defaultSiteEnabled, installNginxSite, undoNginx } from "../system/nginx";
import { ANON_KEY_SHA256, ANON_TERMS_URL, ensureAnonRepo, installPackages, preseedTerms } from "../system/packages";
import { ANON_UNIT, installWatchdog, removeWatchdog, restartUnit } from "../system/systemd";
import { TIMEOUTS } from "../system/timeouts";
import { VERSION } from "../version";
import { holdWatchdogLock } from "../watchdog";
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
const SITE_WAIT_MS = 5 * 60_000;
const SITE_POLL_MS = 15_000;
const DEFAULT_TITLE = "My .anyone site";

export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

/** anon writes the hostname file shortly after it starts with the new HiddenServiceDir. */
async function waitForHostname(ctx: Ctx): Promise<string> {
  const start = ctx.monotonicNow();
  for (;;) {
    const address = (await readTextIfExists(ctx.sys, PATHS.hsHostname))?.trim();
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

/** Publishing the descriptor takes a while; show progress, give up after 5 minutes. */
async function waitForSite(ctx: Ctx, address: string): Promise<boolean> {
  ctx.io.out("    Waiting for your site to appear on the Anyone network (usually 1 to 3 minutes, at most 5)...");
  const start = ctx.monotonicNow();
  for (;;) {
    const p = await ctx.anyone.probe(address);
    if (p.up) {
      ctx.io.out(`    Reachable through the Anyone network (${p.detail}).`);
      return true;
    }
    const elapsed = ctx.monotonicNow() - start;
    if (elapsed + SITE_POLL_MS > SITE_WAIT_MS) {
      ctx.io.out(`    Not reachable yet after 5 minutes (${p.detail}). This happens on a slow network; check later with: sudo anyone-host status`);
      return false;
    }
    ctx.io.out(`    still waiting (${Math.round(elapsed / 1000)} s): ${p.detail}`);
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
 * Configures anon, nginx, the hidden service, the watchdog and the state, holding WATCHDOG_LOCK
 * so no watchdog run restarts anon or nginx meanwhile. Returns the saved state, or null after a
 * failure (rolled back and reported).
 */
async function configure(ctx: Ctx, args: ParsedArgs, before: HostState, step: (s: string) => void): Promise<HostState | null> {
  const rb = new Rollback();
  try {
    step("3/6 Configuring anon and nginx");
    const port = await choosePort(before.port, (p) => ctx.net.tcpReachable("127.0.0.1", p, 500));
    const anon = await applyAnonrc(ctx.sys, port);
    for (const w of anon.warnings) ctx.io.out(`    Note: ${w}`);
    if (anon.changed) {
      rb.add("anon config", async () => {
        await restoreAnonrc(ctx.sys, anon.previous);
        await restartUnit(ctx.sys, ANON_UNIT); // so the running anon drops our hidden service
      });
    }
    let disableDefault = false;
    if (await defaultSiteEnabled(ctx.sys)) {
      ctx.io.out("    nginx's default welcome page listens publicly on port 80. Your .anyone site does not need it.");
      disableDefault = await confirm(ctx.io, "    Turn off nginx's default site?", { yes: args.yes });
    }
    const ng = await installNginxSite(ctx.sys, port, { disableDefault });
    rb.add("nginx site", () => undoNginx(ctx.sys, ng));

    step("4/6 Starting anon and creating your .anyone address");
    await run(ctx.sys, "systemctl", ["enable", "anon"], { timeoutMs: TIMEOUTS.systemctlChange });
    await restartUnit(ctx.sys, ANON_UNIT);
    const address = await waitForHostname(ctx);
    ctx.io.out(`    Your address: ${address}`);

    step("5/6 Installing the watchdog (checks your site every 10 minutes)");
    if (!(await ctx.sys.exists(PATHS.watchdogTimer))) rb.add("watchdog timer", () => removeWatchdog(ctx.sys)); // never one that was already there
    await installWatchdog(ctx.sys);

    return await updateState(ctx.sys, (fresh) => ({
      ...fresh,
      port,
      address,
      disabledDefaultSite: fresh.disabledDefaultSite || ng.disabledDefault,
    }));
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
    await ensureAnonRepo(ctx.sys, ctx.net, platform.codename, opts.anonKeySha256);
    await preseedTerms(ctx.sys);
    step("2/6 Installing anon and nginx (this can take a few minutes)");
    await installPackages(ctx.sys, { sleep: ctx.sleep });
    ctx.io.out(`    anon ${await checkAnonVersion(ctx.sys)}`);

    // ---- configuration (rolled back on failure), with no watchdog run in between ----
    const state = await holdWatchdogLock(
      ctx.sys,
      () => ctx.io.out("    Waiting for a watchdog check in progress to finish (at most a few minutes)..."),
      () => configure(ctx, args, before, step),
    );
    if (!state) return 1;
    const address = state.address!;

    // ---- content and extras (failures here are reported; the host itself is set up) ----
    step("6/6 Your site");
    await waitForSite(ctx, address);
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
      await enableAlerts(ctx, DEFAULT_ALERT_SERVER, false);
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
