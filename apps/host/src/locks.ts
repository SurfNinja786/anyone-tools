import { RUN_DIR } from "./paths";
import type { Sys } from "./sys";

/**
 * Makes sure RUN_DIR exists, is a real directory (chmod refuses a symlink with ELOOP), is 0700,
 * and, when we are root, is owned by root. Called before every lock.
 */
export async function ensureRunDir(sys: Sys, opts: { asRoot?: boolean } = {}): Promise<void> {
  await sys.mkdir(RUN_DIR, 0o700);
  await sys.chmod(RUN_DIR, 0o700);
  if (opts.asRoot ?? process.getuid?.() === 0) await sys.chown(RUN_DIR, 0, 0);
}

/**
 * The only way anyone-host takes a lock (STATE_LOCK, PUBLISH_LOCK): ensures RUN_DIR, then
 * sys.withLock. Never call sys.withLock on these paths directly.
 */
export async function withHostLock<T>(sys: Sys, path: string, fn: () => Promise<T>, opts?: { timeoutMs?: number }): Promise<T> {
  await ensureRunDir(sys);
  return sys.withLock(path, fn, opts);
}
