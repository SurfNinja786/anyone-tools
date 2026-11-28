import { posix } from "node:path";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  /** Added to the inherited environment. */
  env?: Record<string, string>;
  /** Written to the child's stdin. */
  input?: string;
  /** Kill the child after this long. Default 10 minutes. */
  timeoutMs?: number;
}

export interface FileInfo {
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mode: number;
  uid: number;
  gid: number;
}

/**
 * Every local side effect anyone-host has. Production uses realSys (sys-real.ts); tests use
 * FakeSys (test/helpers/fake-sys.ts), so no test touches the real disk, systemctl, apt or anon.
 * Errors carry Node-style `code` values (ENOENT, EEXIST, ENOTEMPTY, EISDIR, ENOTDIR).
 */
export interface Sys {
  /** Runs a program directly (no shell). A missing program returns code 127. */
  exec(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult>;
  /** Follows a symlink at the last path component. */
  readFile(path: string): Promise<Uint8Array>;
  /** Creates or truncates; the file ends with exactly `mode`, whatever the umask. */
  writeFile(path: string, data: string | Uint8Array, mode: number): Promise<void>;
  /** Recursive; an existing directory is fine. A directory it creates ends with exactly `mode`. */
  mkdir(path: string, mode: number): Promise<void>;
  /** lstat-based: true for a dangling symlink. */
  exists(path: string): Promise<boolean>;
  /** lstat: a symlink reports type "symlink". Null when missing. */
  stat(path: string): Promise<FileInfo | null>;
  /** Entry names, sorted. */
  readdir(path: string): Promise<string[]>;
  /** POSIX rename: atomic, replaces a file, symlink or empty directory at `to`. */
  rename(from: string, to: string): Promise<void>;
  /** A missing path is fine. A non-empty directory needs `recursive`. */
  rm(path: string, opts?: { recursive?: boolean }): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  chown(path: string, uid: number, gid: number): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
  readlink(path: string): Promise<string>;
  /** Milliseconds since the epoch. */
  now(): number;
}

export class ExecError extends Error {
  constructor(
    readonly command: string,
    readonly code: number,
    readonly stderr: string,
  ) {
    const tail = stderr.trim().split("\n").filter(Boolean).slice(-5).join(" | ");
    super(`${command} failed (exit ${code}): ${tail || "no error output"}`);
    this.name = "ExecError";
  }
}

/** Runs a command and returns stdout; throws ExecError on a non-zero exit. */
export async function run(sys: Sys, cmd: string, args: string[], opts?: ExecOptions): Promise<string> {
  const r = await sys.exec(cmd, args, opts);
  if (r.code !== 0) throw new ExecError([cmd, ...args].join(" "), r.code, r.stderr || r.stdout);
  return r.stdout;
}

export function isNotFound(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "ENOENT";
}

export async function readText(sys: Sys, path: string): Promise<string> {
  return new TextDecoder().decode(await sys.readFile(path));
}

export async function readTextIfExists(sys: Sys, path: string): Promise<string | null> {
  try {
    return await readText(sys, path);
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

/** Writes a temp file beside `path` with `mode`, then renames it over `path`. */
export async function writeFileAtomic(sys: Sys, path: string, data: string | Uint8Array, mode: number): Promise<void> {
  const tmp = posix.join(posix.dirname(path), `.${posix.basename(path)}.${crypto.randomUUID()}.tmp`);
  try {
    await sys.writeFile(tmp, data, mode);
    await sys.rename(tmp, path);
  } catch (e) {
    await sys.rm(tmp).catch(() => {}); // keep the original error
    throw e;
  }
}
