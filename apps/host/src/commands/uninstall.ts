import { posix } from "node:path";
import { confirm, confirmTyped, describeError, type Command } from "../cli";
import { requireRoot, type Ctx } from "../context";
import { withHostLock } from "../locks";
import { PATHS, PUBLISH_LOCK, STATE_LOCK } from "../paths";
import { releaseId } from "../site/publish";
import { loadState, StateError, type HostState } from "../state";
import { ExecError, run } from "../sys";
import { AnonrcError, unapplyAnonrc, VERIFY_ARGS } from "../system/anonrc";
import { defaultSiteEnabled, foreignNginxSite, removeNginxSite } from "../system/nginx";
import { ANON_UNIT, foreignWatchdogUnits, removeWatchdog, restartUnit, tryRestartUnit } from "../system/systemd";
import { TIMEOUTS } from "../system/timeouts";
import { holdWatchdogLock, WATCHDOG_WAIT_NOTE } from "../watchdog";
import { backupKeys } from "./backup";

export const DELETE_WORDS = "delete my keys";
/**
 * Where the owner's original anonrc goes when uninstall cannot finish with anon happy: not
 * /etc/anon (the package's and AppArmor's), and not the state folder, which uninstall deletes.
 */
export const ANONRC_KEPT_BACKUP = "/var/backups/anonrc.anyone-host.bak";

export const BACKUP_QUESTION =
  "Save a backup of your site keys first? Enter a full path (such as /root/anyone-site-keys.tar), or press Enter to skip: ";
/** Shown before the backup question is asked a second (last) time. */
export const BACKUP_NOT_ABSOLUTE = "Give a full path that starts with /, or press Enter (or type n) to skip.";
const SKIP_WORDS = new Set(["", "n", "no", "skip"]);

/**
 * Asks where to save a key backup. Enter, n, no and skip (any case) skip it; anything else must
 * be an absolute path (a bare "n" once became /root/n). Another answer is asked again once, then
 * the backup is skipped, saying so. Returns the path, or "" to skip.
 */
async function askBackupFile(ctx: Ctx): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const a = ((await ctx.io.prompt(BACKUP_QUESTION)) ?? "").trim();
    if (SKIP_WORDS.has(a.toLowerCase())) return "";
    if (a.startsWith("/")) return a;
    if (attempt >= 2) {
      ctx.io.out(`No backup saved: "${a.slice(0, 200)}" is not a full path. Make one later with: sudo anyone-host backup-keys /root/anyone-site-keys.tar`);
      return "";
    }
    ctx.io.out(BACKUP_NOT_ABSOLUTE);
  }
}

/** Written when anon rejected anonrc without our block, so a re-run does not restart anon either (B6). */
const ANONRC_REJECTED_MARKER = `${PATHS.stateDir}/anonrc-rejected`;
const SETUP_HINT = ' Fix it, or move it away and run "anyone-host setup" again.';

/** `nginx -t`, and when it passes, `systemctl try-reload-or-restart nginx`. A missing nginx is fine. */
async function reloadNginxIfValid(sys: Ctx["sys"]): Promise<void> {
  const r = await sys.exec("nginx", ["-t"], { timeoutMs: TIMEOUTS.nginxTest });
  if (r.code !== 0 || r.timedOut) return;
  await run(sys, "systemctl", ["try-reload-or-restart", "nginx"], { timeoutMs: TIMEOUTS.nginxReload });
}

const code = (e: unknown) => (e as { code?: unknown } | null)?.code;

/** Copies PATHS.anonrcBackup out of the state folder, never over an existing file. Returns the path. */
async function keepAnonrcBackup(ctx: Ctx): Promise<string | null> {
  if (!(await ctx.sys.exists(PATHS.anonrcBackup))) return null;
  await ctx.sys.mkdir(posix.dirname(ANONRC_KEPT_BACKUP), 0o755);
  for (const dest of [ANONRC_KEPT_BACKUP, `${ANONRC_KEPT_BACKUP}.${releaseId(ctx.sys.now())}`]) {
    try {
      await ctx.sys.copyFileNoFollow(PATHS.anonrcBackup, dest, 0o600);
      return dest;
    } catch (e) {
      if (code(e) !== "EEXIST") throw e;
    }
  }
  throw new Error(`${ANONRC_KEPT_BACKUP} and its timestamped name both exist already`);
}

/**
 * Asks every question first, then removes, in an order that makes an interrupted run safe to
 * repeat (each step is a no-op once its target is gone): the watchdog, our anonrc block, the nginx
 * site, the web root, the keys (only after two confirmations), and the state folder last, since it
 * records what to restore (disabledDefaultSite). anon and nginx stay installed.
 */
export const uninstallCommand: Command = async (ctx, args) => {
  requireRoot(ctx);
  const { sys } = ctx;
  let state: HostState;
  try {
    state = await loadState(sys); // a plain read; a missing file is fine (nothing recorded to restore)
  } catch (e) {
    if (!(e instanceof StateError)) throw e;
    throw new StateError(
      `uninstall needs it to know whether to turn nginx's default site back on: ${e.message.replace(SETUP_HINT, "")}. ` +
        "Fix it, or move it away and run uninstall again (nginx's default site then stays as it is).",
    );
  }
  ctx.io.out(
    `This removes anyone-host's watchdog, its anon and nginx settings and the published site files. ` +
      `anon and nginx stay installed. Your source folder (such as ${PATHS.siteSource}) is not touched.`,
  );
  if (!(await confirm(ctx.io, "Uninstall anyone-host?", { yes: args.yes }))) {
    ctx.io.out("Nothing was changed.");
    return 1;
  }

  // ---- every question before the first change ----
  const haveKeys = (await sys.stat(PATHS.hsDir))?.type === "dir";
  let backupFile = "";
  let deleteKeys = false;
  if (haveKeys && ctx.io.interactive) {
    backupFile = await askBackupFile(ctx);
    ctx.io.out(
      `Your site keys in ${PATHS.hsDir} ARE your address${state.address ? ` (${state.address})` : ""}. ` +
        "Without them, or a backup, that address is gone for good. Keeping them lets a later setup bring the same address back.",
    );
    deleteKeys =
      (await confirm(ctx.io, "Delete the site keys?", { yes: false })) &&
      (await confirmTyped(ctx.io, `Type "${DELETE_WORDS}" to confirm: `, DELETE_WORDS));
  }
  if (backupFile) ctx.io.out(`Saved your keys to ${await backupKeys(ctx, backupFile, false)}.`); // a failure stops here, before any removal

  // ---- removals ----
  let warned = false;
  const warn = (msg: string) => {
    warned = true;
    ctx.io.err(`Warning: ${msg}`);
  };
  const foreignUnits = await foreignWatchdogUnits(sys);
  if (foreignUnits.length > 0) {
    for (const f of foreignUnits) warn(`${f} was not written by anyone-host, so it was left alone.`);
  } else if ((await sys.exists(PATHS.watchdogTimer)) || (await sys.exists(PATHS.watchdogService))) {
    await removeWatchdog(sys); // also stops a check in progress
    ctx.io.out("Removed the watchdog timer.");
  }
  await holdWatchdogLock(
    sys,
    () => ctx.io.out(WATCHDOG_WAIT_NOTE),
    async () => {
      // B6: while the state folder is there, this or an earlier (interrupted) run may have removed
      // our block without restarting anon, so anon may still serve the old site.
      const stateLeft = await sys.exists(PATHS.stateDir);
      try {
        if (await unapplyAnonrc(sys)) {
          await restartUnit(sys, ANON_UNIT);
          ctx.io.out(`Removed the hidden service from ${PATHS.anonrc}.`);
        } else if (stateLeft && !(await sys.exists(ANONRC_REJECTED_MARKER))) {
          // Never restart anon onto a config it rejects (an earlier run may have been killed in this very check):
          // that goes the AnonrcError way below (marker, warning, the backup kept).
          if (await sys.exists(PATHS.anonBin)) {
            try {
              await run(sys, PATHS.anonBin, VERIFY_ARGS, { timeoutMs: TIMEOUTS.verifyConfig });
            } catch (e) {
              if (!(e instanceof ExecError)) throw e;
              throw new AnonrcError(`anon reports a problem in ${PATHS.anonrc}: ${e.message}; anon was not restarted`);
            }
          }
          await tryRestartUnit(sys, ANON_UNIT).catch((e) => warn(`could not restart anon: ${describeError(e)}`));
        }
        await sys.rm(PATHS.anonrcBackup); // anonrc is back as the owner had it: a stale copy must never be restored
      } catch (e) {
        if (!(e instanceof AnonrcError)) throw e;
        warn(`${describeError(e)}.`);
        if (stateLeft) await sys.writeFile(ANONRC_REJECTED_MARKER, "", 0o600).catch(() => {}); // a re-run must not restart anon either
        const kept = await keepAnonrcBackup(ctx);
        if (kept) {
          ctx.io.out(`Your anonrc from before anyone-host is saved at ${kept} (only root can read it). It is not restored by itself.`);
          ctx.io.out(`Compare it with: diff ${kept} ${PATHS.anonrc}    Restore it, if you want, with: cp ${kept} ${PATHS.anonrc}`);
        }
      }

      const foreignSite = await foreignNginxSite(sys);
      if (foreignSite) {
        warn(`${foreignSite}, so the nginx site was left alone.`);
      } else {
        try {
          const siteFiles = (await sys.exists(PATHS.nginxSiteAvailable)) || (await sys.exists(PATHS.nginxSiteEnabled));
          const restoreDefault = state.disabledDefaultSite && (await sys.exists(PATHS.nginxDefaultAvailable)) && !(await defaultSiteEnabled(sys));
          if (siteFiles || restoreDefault) {
            await removeNginxSite(sys, { restoreDefault: state.disabledDefaultSite });
            ctx.io.out(restoreDefault ? "Removed the nginx site and turned nginx's default site back on." : "Removed the nginx site.");
          } else if (stateLeft) {
            await reloadNginxIfValid(sys); // B6: an interrupted run may have removed files without reloading
          }
        } catch (e) {
          warn(`${describeError(e)}. Check nginx with: nginx -t`);
        }
      }
      if (await sys.exists(PATHS.webRoot)) {
        await withHostLock(sys, PUBLISH_LOCK, () => sys.rm(PATHS.webRoot, { recursive: true }));
        ctx.io.out("Removed the published site files.");
      }

      if (haveKeys) {
        if (deleteKeys) {
          await sys.rm(PATHS.hsDir, { recursive: true });
          ctx.io.out("Deleted the site keys.");
        } else if (!ctx.io.interactive) {
          ctx.io.out(`Kept your site keys in ${PATHS.hsDir} (deleting them needs two confirmations in a terminal).`);
        } else {
          ctx.io.out(`Kept your site keys in ${PATHS.hsDir}.`);
        }
      }
      if (await sys.exists(PATHS.stateDir)) await withHostLock(sys, STATE_LOCK, () => sys.rm(PATHS.stateDir, { recursive: true }));
    },
  );
  ctx.io.out(`${warned ? "Done, with the warning above." : "Done."} anon and nginx stay installed. To remove the program itself: sudo rm ${PATHS.binary}`);
  return warned ? 1 : 0;
};
