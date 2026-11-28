import { posix } from "node:path";
import { confirm, confirmTyped, describeError, type Command } from "../cli";
import { requireRoot, type Ctx } from "../context";
import { withHostLock } from "../locks";
import { PATHS, PUBLISH_LOCK, STATE_LOCK } from "../paths";
import { releaseId } from "../site/publish";
import { loadState } from "../state";
import { AnonrcError, unapplyAnonrc } from "../system/anonrc";
import { defaultSiteEnabled, removeNginxSite } from "../system/nginx";
import { ANON_UNIT, removeWatchdog, restartUnit } from "../system/systemd";
import { holdWatchdogLock } from "../watchdog";
import { backupKeys } from "./backup";

export const DELETE_WORDS = "delete my keys";
/**
 * Where the owner's original anonrc goes when uninstall cannot finish with anon happy: not
 * /etc/anon (the package's and AppArmor's), and not the state folder, which uninstall deletes.
 */
export const ANONRC_KEPT_BACKUP = "/var/backups/anonrc.anyone-host.bak";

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
  const state = await loadState(sys); // a plain read; a missing file is fine (nothing recorded to restore)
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
    backupFile = ((await ctx.io.prompt("Save a backup of your site keys first? Enter a file path, or press Enter to skip: ")) ?? "").trim();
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
  if ((await sys.exists(PATHS.watchdogTimer)) || (await sys.exists(PATHS.watchdogService))) {
    await removeWatchdog(sys); // also stops a check in progress
    ctx.io.out("Removed the watchdog timer.");
  }
  let ok = true;
  await holdWatchdogLock(
    sys,
    () => ctx.io.out("Waiting for a watchdog check in progress to finish (at most a few minutes)..."),
    async () => {
      try {
        if (await unapplyAnonrc(sys)) {
          await restartUnit(sys, ANON_UNIT);
          ctx.io.out(`Removed the hidden service from ${PATHS.anonrc}.`);
        }
        await sys.rm(PATHS.anonrcBackup); // anonrc is back as the owner had it: a stale copy must never be restored
      } catch (e) {
        if (!(e instanceof AnonrcError)) throw e;
        ok = false;
        ctx.io.err(`Warning: ${describeError(e)}.`);
        const kept = await keepAnonrcBackup(ctx);
        if (kept) {
          ctx.io.out(`Your anonrc from before anyone-host is saved at ${kept} (only root can read it). It is not restored by itself.`);
          ctx.io.out(`Compare it with: diff ${kept} ${PATHS.anonrc}    Restore it, if you want, with: cp ${kept} ${PATHS.anonrc}`);
        }
      }

      const siteFiles = (await sys.exists(PATHS.nginxSiteAvailable)) || (await sys.exists(PATHS.nginxSiteEnabled));
      const restoreDefault = state.disabledDefaultSite && (await sys.exists(PATHS.nginxDefaultAvailable)) && !(await defaultSiteEnabled(sys));
      if (siteFiles || restoreDefault) {
        await removeNginxSite(sys, { restoreDefault: state.disabledDefaultSite });
        ctx.io.out(restoreDefault ? "Removed the nginx site and turned nginx's default site back on." : "Removed the nginx site.");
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
  ctx.io.out(`Done. anon and nginx stay installed. To remove the program itself: sudo rm ${PATHS.binary}`);
  return ok ? 0 : 1;
};
