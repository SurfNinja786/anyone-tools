import { sanitizeLogLine } from "@anyone-tools/common";
import { posix } from "node:path";
import { UsageError, type Command } from "../cli";
import { requireRoot, type Ctx } from "../context";
import { PATHS } from "../paths";
import { ensureStateDir } from "../state";
import { run } from "../sys";
import { TIMEOUTS } from "../system/timeouts";
import { sourceTrustWarnings } from "../trust";

export const KEY_WARNING =
  "This backup IS your site's address. Anyone who gets it can run a site at your address and pretend to be you. " +
  "Keep it offline (a USB stick or a password manager), never inside your site's folder, and never send it to anyone.";

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

/**
 * Never a destination: the published site, the site source, anon's data (the keys themselves) and
 * the state folder (uninstall deletes all of these, and two are world-readable).
 */
const PROTECTED = [PATHS.hsDir, PATHS.anonDataDir, PATHS.webRoot, PATHS.siteSource, PATHS.stateDir, PATHS.stateTmpDir];
/** Shared or cleared at boot: a backup there is readable by others or gone after a reboot. */
const TEMP_DIRS = ["/tmp", "/var/tmp", "/dev/shm", "/run"];
/** link(2) is not supported here (vfat, some FUSE); fall back to an exclusive copy. */
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);
/** chown is not supported here (vfat, NFS root squash); the mode check afterwards reports it. */
const NO_CHOWN = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EINVAL"]);

/** The build tar in PATHS.stateTmpDir: keys-<ms since the epoch>-<uuid>.tar. */
const TEMP_TAR = /^keys-(\d{1,15})-[0-9a-f-]{36}\.tar$/;
/** A temp tar this old (or dated this far ahead: the clock stepped back) is left over and removed. */
const STALE_TEMP_MS = 60 * 60_000;

const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
const exists = (out: string) => new BackupError(`${out} already exists; choose another name, or pass --force to overwrite it`);

/** Single-quoted for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Tars the hidden-service key folder into `file` (0600, root-owned where the file system allows).
 * The tar is built in the root-only PATHS.stateTmpDir, copied to a temp file beside the
 * destination, then put in place with link(2) (never overwrites) or, with `force`, rename(2)
 * (replaces a file or a symlink itself, never writing through it). Returns the path written.
 */
export async function backupKeys(ctx: Ctx, file: string, force: boolean): Promise<string> {
  const { sys } = ctx;
  if ((await sys.stat(PATHS.hsDir))?.type !== "dir") throw new BackupError(`there are no site keys at ${PATHS.hsDir} yet; run setup first`);
  const asked = posix.resolve(ctx.cwd, file);
  let dir: string;
  try {
    dir = await sys.realpath(posix.dirname(asked));
  } catch (e) {
    if (code(e) === "ENOENT" || code(e) === "ENOTDIR") throw new BackupError(`the folder ${posix.dirname(asked)} does not exist`);
    throw e;
  }
  if ((await sys.stat(dir))?.type !== "dir") throw new BackupError(`the folder ${posix.dirname(asked)} does not exist`);
  const out = posix.join(dir, posix.basename(asked));
  for (const d of PROTECTED) {
    const real = await sys.realpath(d).catch(() => null);
    if (inside(asked, d) || inside(out, d) || (real !== null && inside(out, real))) {
      throw new BackupError(`save the backup somewhere private, not inside ${d}`);
    }
  }
  const existing = await sys.stat(out);
  if (existing && !force) throw exists(out);
  if (existing && existing.type !== "file" && existing.type !== "symlink") {
    throw new BackupError(`${out} is ${existing.type === "dir" ? "a folder" : "something else"}, not a file; give a file name for the backup`);
  }

  const trusted = ctx.sudoUid === null ? [0] : [0, ctx.sudoUid];
  for (const w of await sourceTrustWarnings(sys, dir, trusted)) ctx.io.out(`Note: ${w}, so another user could read or replace the backup.`);
  if (TEMP_DIRS.some((t) => inside(dir, t))) ctx.io.out(`Note: ${dir}: this folder is shared or temporary; move the backup somewhere you control.`);

  await ensureStateDir(sys);
  await sys.mkdir(PATHS.stateTmpDir, 0o700);
  await sys.chmod(PATHS.stateTmpDir, 0o700); // both refuse a symlink (ELOOP)
  await sys.chown(PATHS.stateTmpDir, 0, 0);
  // Left by an interrupted run. The time is in the name (FileInfo has no mtime), as for update's temp
  // binaries; a recent one may belong to a backup running right now, so only stale ones go.
  const now = sys.now();
  for (const name of await sys.readdir(PATHS.stateTmpDir)) {
    const m = TEMP_TAR.exec(name);
    if (!m) continue;
    const ts = Number(m[1]);
    if (now - ts >= STALE_TEMP_MS || ts > now + STALE_TEMP_MS) await sys.rm(posix.join(PATHS.stateTmpDir, name));
  }
  const chownRoot = async (p: string) => {
    try {
      await sys.chown(p, 0, 0);
    } catch (e) {
      if (!NO_CHOWN.has(code(e) as string)) throw e;
    }
  };

  const tmp = posix.join(PATHS.stateTmpDir, `keys-${now}-${crypto.randomUUID()}.tar`);
  const sibling = posix.join(dir, `.${posix.basename(out)}.${crypto.randomUUID()}.tmp`);
  try {
    await sys.writeFile(tmp, "", 0o600, { exclusive: true }); // tar keeps an existing file's mode
    await run(sys, "tar", ["-C", PATHS.anonDataDir, "-cf", tmp, "anyone-site"], { timeoutMs: TIMEOUTS.tar });
    await sys.copyFileNoFollow(tmp, sibling, 0o600);
    await chownRoot(sibling);
    if (existing) {
      await sys.rename(sibling, out);
    } else {
      try {
        await sys.link(sibling, out);
      } catch (e) {
        if (code(e) === "EEXIST") throw exists(out);
        if (!NO_LINK.has(code(e) as string)) throw e;
        try {
          await sys.copyFileNoFollow(sibling, out, 0o600); // O_EXCL: never overwrites either
        } catch (e2) {
          if (code(e2) === "EEXIST") throw exists(out);
          throw e2;
        }
        try {
          await chownRoot(out);
        } catch (e3) {
          await sys.rm(out).catch(() => {});
          throw e3;
        }
      }
    }
    await sys.fsyncDir(dir);
  } finally {
    await sys.rm(sibling).catch(() => {}); // gone after a rename; after a link, only this extra name goes
    await sys.rm(tmp).catch(() => {});
  }
  const st = await sys.stat(out);
  if (!st || st.type !== "file" || (st.mode & 0o777) !== 0o600 || st.uid !== 0) {
    ctx.io.out(
      `Warning: ${out} has mode ${((st?.mode ?? 0) & 0o777).toString(8)} and owner uid ${st?.uid ?? "?"}, not 600 and root. ` +
        "This file system cannot keep it private (vfat or NFS, for example): anyone who can read this disk can read your keys.",
    );
  }
  return out;
}

/** anon refuses a hidden-service folder with the wrong owner or mode, so the restore sets both. */
export function restoreSteps(file: string): string {
  return `To restore it (on this server, or a new one after setup):
  sudo systemctl stop anon@default
  sudo tar -C ${PATHS.anonDataDir} -xf ${shellQuote(file)}
  sudo chown -R debian-anon:debian-anon ${PATHS.hsDir}
  sudo find ${PATHS.hsDir} -type d -exec chmod 700 {} +
  sudo find ${PATHS.hsDir} -type f -exec chmod 600 {} +
  sudo systemctl start anon@default`;
}

export const backupCommand: Command = async (ctx, args) => {
  requireRoot(ctx);
  if (args.args.length !== 1) throw new UsageError("usage: anyone-host backup-keys <file>");
  ctx.io.out(KEY_WARNING);
  const out = await backupKeys(ctx, args.args[0]!, args.force);
  ctx.io.out(`Saved your site keys to ${sanitizeLogLine(out)}.`);
  ctx.io.out(restoreSteps(out));
  return 0;
};
