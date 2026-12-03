import { posix } from "node:path";

export interface ExecResult {
  /** Exit code. 124 after a timeout, 126 for a program that cannot run, 127 for a missing one. */
  code: number;
  /** At most 1 MiB each; longer output ends with a truncation marker. */
  stdout: string;
  stderr: string;
  /**
   * True when the deadline passed (the child got SIGTERM, then SIGKILL 5 s later). Callers must
   * treat it as a failure; `run` throws. realSys always sets it; fake handlers may leave it out.
   */
  timedOut?: boolean;
}

export interface ExecOptions {
  /**
   * Merged over the fixed base environment (PATH=/usr/sbin:/usr/bin:/sbin:/bin, LC_ALL=C, LANG=C,
   * HOME=/root, plus JOURNAL_STREAM when set). Nothing else is inherited from our environment.
   */
  env?: Record<string, string>;
  /** Written to the child's stdin. */
  input?: string;
  /**
   * Deadline for the whole run, output included. Default 10 minutes. On expiry only the direct
   * child gets SIGTERM, then SIGKILL; descendants are not killed and may keep running. Output that
   * a descendant keeps open is read for at most 2 s after the direct child exits.
   */
  timeoutMs?: number;
}

/** A file being written in chunks (Sys.createFile). */
export interface FileWriter {
  /** Appends the whole chunk. */
  write(chunk: Uint8Array): Promise<void>;
  /** fsyncs and closes. The file stays. */
  close(): Promise<void>;
  /** Closes (if open) and removes the file. Never throws. */
  abort(): Promise<void>;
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
 * test/sys-contract.test.ts runs the same cases against both, so the fake cannot drift.
 *
 * Errors carry Node-style `code` values (ENOENT, EEXIST, ENOTEMPTY, EISDIR, ENOTDIR, ELOOP, EINVAL).
 *
 * Symlink contract (anyone-host runs as root over folders other users can write to):
 * - Calls that CHANGE a path never follow a symlink at the last component: writeFile, chmod and
 *   chown throw ELOOP on a symlink (dangling or not) and leave its target alone. Symlinks in the
 *   parent directories are followed, as the kernel does.
 * - readFile, readdir and mkdir (an existing directory) follow symlinks, up to 40 hops (ELOOP).
 * - stat, exists, readlink, rename, rm and symlink act on the link itself.
 */
export interface Sys {
  /**
   * Runs a program directly (no shell) in a fixed environment (see ExecOptions.env). A missing
   * program returns code 127, one that cannot be executed 126, a timeout 124 with timedOut.
   */
  exec(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult>;
  /** Follows symlinks. */
  readFile(path: string): Promise<Uint8Array>;
  /**
   * Creates or truncates; the file ends with exactly `mode`, whatever the umask, and is fsynced.
   * A symlink at `path` is refused with ELOOP (O_NOFOLLOW); mode and data land on the inode that
   * was opened. `exclusive` (O_EXCL): anything already at `path`, a symlink included, gives EEXIST.
   */
  writeFile(path: string, data: string | Uint8Array, mode: number, opts?: { exclusive?: boolean }): Promise<void>;
  /**
   * Reads a regular file without following a symlink at `path` (ELOOP). A directory gives EISDIR,
   * any other non-regular file EINVAL, and more than `maxBytes` EFBIG. Use it for any file a
   * non-root user could have planted or swapped (site folders, backups). See `within`.
   */
  readFileNoFollow(path: string, opts: { maxBytes: number; within?: string }): Promise<Uint8Array>;
  /**
   * Streams `src` (opened O_NOFOLLOW, checked to be a regular file: ELOOP, EISDIR, EINVAL) into a
   * NEW file `dst` (O_EXCL|O_NOFOLLOW: EEXIST if anything is there) with exactly `mode`, then
   * fsyncs it. A failed copy removes `dst`. Returns the bytes copied. `within` applies to `src`.
   * `maxBytes`: a source whose fstat size is over it gives EFBIG before `dst` is created, and one
   * that grows past it while copying gives EFBIG with `dst` removed.
   *
   * `within` (both calls): an already-resolved root (from `realpath`, computed once by the caller).
   * After opening, the descriptor's real path (/proc/self/fd) must be `within` joined with `path`'s
   * part below `within`. Otherwise a parent directory was swapped for a symlink after the walk, or
   * `path` is not under `within`: the handle is closed and EXDEV ("changed during publish") thrown.
   * The check cannot see a hard link: a link inside `within` to a file elsewhere passes it.
   *
   * `owner` (copyFileNoFollow only) guards against that: after opening, the descriptor is fstat'ed,
   * and a source NOT owned by `owner` is refused with EPERM (nothing created) when it has more than
   * one link or is not readable by everyone. So a user who owns the site folder cannot hard-link
   * /etc/shadow into it and have root copy it into a world-readable release, even where
   * fs.protected_hardlinks=0. fs.protected_hardlinks=1 (the Debian/Ubuntu default) stops such a
   * link being made at all; `owner` is the second defense for hosts that turned it off.
   */
  copyFileNoFollow(
    src: string,
    dst: string,
    mode: number,
    opts?: { within?: string; maxBytes?: number; owner?: number },
  ): Promise<number>;
  /**
   * Creates a NEW file at `path` (O_EXCL|O_NOFOLLOW: EEXIST if anything is there, a symlink
   * included) with exactly `mode`, for streaming a large download to disk. See FileWriter.
   */
  createFile(path: string, mode: number): Promise<FileWriter>;
  /** Resolves every symlink in `path` (realpath(3)). ENOENT when anything along it is missing. */
  realpath(path: string): Promise<string>;
  /** fsyncs a directory, so a rename or create inside it survives a power cut. ENOTDIR for a file. */
  fsyncDir(path: string): Promise<void>;
  /**
   * Runs `fn` holding an exclusive lock file at `path` (created O_EXCL|O_NOFOLLOW, holding
   * "<pid> <starttime>" from /proc/<pid>/stat), removed afterwards. Waits up to `timeoutMs`
   * (default 10 s), then throws EBUSY. A lock is stale, and taken over at once, when its pid is
   * dead or alive with another start time (a reused pid); age does not matter. An empty or
   * unparsable lock (a crash between create and write) is stale after 30 s. While a lock is held,
   * SIGINT, SIGTERM and SIGHUP remove it (only if it is still the inode we created) and exit 130,
   * 143 or 129. A lock whose start time is "0" (its holder could not read its own) is respected
   * while its pid is alive.
   * Not re-entrant: a nested call on the same path waits and fails.
   */
  withLock<T>(path: string, fn: () => Promise<T>, opts?: { timeoutMs?: number }): Promise<T>;
  /** Recursive; an existing directory is fine. A directory it creates ends with exactly `mode`. */
  mkdir(path: string, mode: number): Promise<void>;
  /** lstat-based: true for a dangling symlink. */
  exists(path: string): Promise<boolean>;
  /** lstat: a symlink reports type "symlink". Null when missing. */
  stat(path: string): Promise<FileInfo | null>;
  /** Entry names, sorted. Follows symlinks. */
  readdir(path: string): Promise<string[]>;
  /** POSIX rename: atomic, replaces a file, symlink or empty directory at `to`. */
  rename(from: string, to: string): Promise<void>;
  /** A missing path is fine. A non-empty directory needs `recursive`. */
  rm(path: string, opts?: { recursive?: boolean }): Promise<void>;
  /**
   * Refuses a symlink with ELOOP and anything but a regular file or a directory with EINVAL (from
   * lstat, before opening). The mode is set through an O_NOFOLLOW descriptor of the same inode.
   */
  chmod(path: string, mode: number): Promise<void>;
  /** lchown semantics: refuses a symlink with ELOOP and never changes a link's target. */
  chown(path: string, uid: number, gid: number): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
  /**
   * link(2): a second name `newPath` for the file at `existing` (not followed if it is a symlink).
   * Never overwrites: anything at `newPath`, a dangling symlink included, gives EEXIST. Some file
   * systems (vfat, some FUSE) refuse hard links with EPERM or ENOTSUP.
   */
  link(existing: string, newPath: string): Promise<void>;
  readlink(path: string): Promise<string>;
  /** Milliseconds since the epoch. */
  now(): number;
}

/** After an exec deadline's SIGTERM, a child that is still running gets SIGKILL this much later. */
export const DEFAULT_KILL_GRACE_MS = 5_000;

/** How long withLock waits for a held lock before EBUSY, unless the caller passes `timeoutMs`. */
export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

/** copyFileNoFollow's EPERM message for a source that fails the `owner` check. */
export const HARD_LINK_REFUSED = "a hard link to a file owned by another user, or not readable by everyone";

/** The error shape both implementations throw for a refused symlink and other contract errors. */
export function sysError(code: string, path: string, message = code): Error & { code: string; path: string } {
  return Object.assign(new Error(`${message}: ${path}`), { code, path });
}

export class ExecError extends Error {
  constructor(
    readonly command: string,
    readonly code: number,
    readonly stderr: string,
    readonly timedOut = false,
    timeoutMs?: number,
  ) {
    const tail = stderr.trim().split("\n").filter(Boolean).slice(-5).join(" | ");
    super(
      timedOut
        ? `${command} timed out${timeoutMs !== undefined ? ` after ${timeoutMs} ms` : ""}: ${tail || "no error output"}`
        : `${command} failed (exit ${code}): ${tail || "no error output"}`,
    );
    this.name = "ExecError";
  }
}

/** Runs a command and returns stdout; throws ExecError on a non-zero exit or a timeout. */
export async function run(sys: Sys, cmd: string, args: string[], opts?: ExecOptions): Promise<string> {
  const r = await sys.exec(cmd, args, opts);
  if (r.code !== 0 || r.timedOut) {
    throw new ExecError([cmd, ...args].join(" "), r.code, r.stderr || r.stdout, r.timedOut === true, opts?.timeoutMs);
  }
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

/**
 * Writes a new temp file beside `path` (exclusive, no-follow, fsynced) with `mode`, chowns it to
 * `owner` if given, renames it over `path`, then fsyncs the directory so the rename is durable.
 */
export async function writeFileAtomic(
  sys: Sys,
  path: string,
  data: string | Uint8Array,
  mode: number,
  opts: { owner?: { uid: number; gid: number } } = {},
): Promise<void> {
  const dir = posix.dirname(path);
  const tmp = posix.join(dir, `.${posix.basename(path)}.${crypto.randomUUID()}.tmp`);
  try {
    await sys.writeFile(tmp, data, mode, { exclusive: true });
    if (opts.owner) await sys.chown(tmp, opts.owner.uid, opts.owner.gid);
    await sys.rename(tmp, path);
  } catch (e) {
    await sys.rm(tmp).catch(() => {}); // keep the original error
    throw e;
  }
  await sys.fsyncDir(dir);
}
