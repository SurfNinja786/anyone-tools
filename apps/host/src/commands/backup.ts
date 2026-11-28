import { posix } from "node:path";
import { UsageError, type Command } from "../cli";
import { requireRoot, type Ctx } from "../context";
import { PATHS } from "../paths";
import { ensureStateDir } from "../state";
import { run } from "../sys";
import { TIMEOUTS } from "../system/timeouts";

export const KEY_WARNING =
  "This backup IS your site's address. Anyone who gets it can run a site at your address and pretend to be you. " +
  "Keep it offline (a USB stick or a password manager), never inside your site's folder, and never send it to anyone.";

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
const code = (e: unknown) => (e as { code?: unknown } | null)?.code;

/**
 * Tars the hidden-service key folder into `file` (0600, root-owned). The tar is built in the
 * root-only PATHS.stateTmpDir, never in the destination folder, then copied out with
 * copyFileNoFollow, which refuses anything already there (a symlink included). With `force` an
 * existing file is replaced through a sibling temp file and a rename, which never writes through
 * a symlink. Returns the path written.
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
  for (const d of [PATHS.hsDir, PATHS.webRoot, PATHS.siteSource]) {
    if (inside(asked, d) || inside(out, d)) throw new BackupError(`save the backup somewhere private, not inside ${d}`);
  }
  const existing = await sys.exists(out);
  if (existing && !force) throw new BackupError(`${out} already exists; choose another name, or pass --force to overwrite it`);

  await ensureStateDir(sys);
  await sys.mkdir(PATHS.stateTmpDir, 0o700);
  await sys.chmod(PATHS.stateTmpDir, 0o700); // both refuse a symlink (ELOOP)
  await sys.chown(PATHS.stateTmpDir, 0, 0);
  const tmp = posix.join(PATHS.stateTmpDir, `keys-${crypto.randomUUID()}.tar`);
  try {
    await sys.writeFile(tmp, "", 0o600, { exclusive: true }); // tar keeps an existing file's mode
    await run(sys, "tar", ["-C", PATHS.anonDataDir, "-cf", tmp, "anyone-site"], { timeoutMs: TIMEOUTS.tar });
    if (!existing) {
      try {
        await sys.copyFileNoFollow(tmp, out, 0o600);
      } catch (e) {
        if (code(e) === "EEXIST") throw new BackupError(`${out} already exists; choose another name, or pass --force to overwrite it`);
        throw e;
      }
      await sys.chown(out, 0, 0);
    } else {
      const sibling = posix.join(dir, `.${posix.basename(out)}.${crypto.randomUUID()}.tmp`);
      try {
        await sys.copyFileNoFollow(tmp, sibling, 0o600);
        await sys.chown(sibling, 0, 0);
        await sys.rename(sibling, out);
      } catch (e) {
        await sys.rm(sibling).catch(() => {});
        throw e;
      }
    }
    await sys.fsyncDir(dir);
  } finally {
    await sys.rm(tmp).catch(() => {});
  }
  return out;
}

/** anon refuses a hidden-service folder with the wrong owner or mode, so the restore sets both. */
export function restoreSteps(file: string): string {
  return `To restore it (on this server, or a new one after setup):
  sudo systemctl stop anon@default
  sudo tar -C ${PATHS.anonDataDir} -xf ${file}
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
  ctx.io.out(`Saved your site keys to ${out} (only root can read it).`);
  ctx.io.out(restoreSteps(out));
  return 0;
};
