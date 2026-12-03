import { constants, lstatSync, unlinkSync, type Stats } from "node:fs";
import { lchown, link, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, unlink } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { posix } from "node:path";
import { DEFAULT_KILL_GRACE_MS, DEFAULT_LOCK_TIMEOUT_MS, HARD_LINK_REFUSED, isNotFound, sysError, type ExecOptions, type ExecResult, type FileInfo, type FileWriter, type Sys } from "./sys";

const { O_WRONLY, O_RDONLY, O_CREAT, O_TRUNC, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = constants;
/** O_NONBLOCK so a FIFO planted at the path cannot hang us; it has no effect on regular files. */
const WRITE_FLAGS = O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_NONBLOCK;
const CREATE_FLAGS = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK;
const READ_FLAGS = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const CHUNK = 65_536;

const LOCK_RETRY_MS = 50;
const LOCK_UNWRITTEN_STALE_MS = 30_000;

const errCode = (e: unknown): unknown => (e as { code?: unknown })?.code;

/**
 * chmod without following a symlink: lstat refuses a link (ELOOP) and anything but a regular file
 * or a directory (EINVAL), so a FIFO or device node is never opened. The mode is then set only
 * through an O_NOFOLLOW descriptor checked to be the same inode; there is no path fallback.
 */
async function chmodNoFollow(path: string, mode: number): Promise<void> {
  const before = await lstat(path, { bigint: true });
  if (before.isSymbolicLink()) throw sysError("ELOOP", path, "refusing to chmod a symlink");
  if (!before.isFile() && !before.isDirectory()) throw sysError("EINVAL", path, "refusing to chmod a special file");
  const fh = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const now = await fh.stat({ bigint: true });
    if (now.ino !== before.ino || now.dev !== before.dev) throw sysError("EINVAL", path, "path changed during chmod");
    await fh.chmod(mode);
  } finally {
    await fh.close();
  }
}

type Handle = Awaited<ReturnType<typeof open>>;

/** The real path `path` must have once opened, if it is under the resolved root `within`. */
function expectedUnder(path: string, within: string): string | null {
  const root = posix.resolve(within);
  const rel = posix.relative(root, posix.resolve(path));
  if (rel === "" || rel === ".." || rel.startsWith("../") || posix.isAbsolute(rel)) return null;
  return posix.join(root, rel);
}

/**
 * Opens `path` O_NOFOLLOW for reading and requires a regular file. With `within`, the opened
 * descriptor's real path must be the expected one, or a parent was swapped: EXDEV.
 */
async function openRegularNoFollow(path: string, within?: string): Promise<{ fh: Handle; size: number; st: Stats }> {
  const expected = within === undefined ? null : expectedUnder(path, within);
  if (within !== undefined && expected === null) throw sysError("EXDEV", path, `not inside ${within}; changed during publish`);
  const fh = await open(path, READ_FLAGS); // ELOOP on a symlink
  try {
    if (expected !== null && (await readlink(`/proc/self/fd/${fh.fd}`)) !== expected) {
      throw sysError("EXDEV", path, "changed during publish (a folder became a link)");
    }
    const s = await fh.stat();
    if (s.isDirectory()) throw sysError("EISDIR", path, "is a directory");
    if (!s.isFile()) throw sysError("EINVAL", path, "not a regular file");
    return { fh, size: Number(s.size), st: s };
  } catch (e) {
    await fh.close();
    throw e;
  }
}

async function readFileNoFollow(path: string, maxBytes: number, within?: string): Promise<Uint8Array> {
  const { fh, size } = await openRegularNoFollow(path, within);
  try {
    if (size > maxBytes) throw sysError("EFBIG", path, `file is over ${maxBytes} bytes`);
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const buf = new Uint8Array(CHUNK);
      const { bytesRead } = await fh.read(buf, 0, CHUNK, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw sysError("EFBIG", path, `file is over ${maxBytes} bytes`); // it grew
      parts.push(buf.subarray(0, bytesRead));
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  } finally {
    await fh.close();
  }
}

async function copyFileNoFollow(
  src: string,
  dst: string,
  mode: number,
  opts: { within?: string; maxBytes?: number; owner?: number } = {},
): Promise<number> {
  const max = opts.maxBytes ?? Number.POSITIVE_INFINITY;
  const { fh: from, size, st } = await openRegularNoFollow(src, opts.within);
  try {
    // From the descriptor's fstat, not the path: this is the inode we are about to read.
    if (opts.owner !== undefined && st.uid !== opts.owner && (st.nlink > 1 || (st.mode & 0o004) === 0)) {
      throw sysError("EPERM", src, HARD_LINK_REFUSED);
    }
    if (size > max) throw sysError("EFBIG", src, `file is over ${max} bytes`);
    const to = await open(dst, CREATE_FLAGS, mode); // EEXIST for anything already there
    let total = 0;
    try {
      await to.chmod(mode);
      const buf = new Uint8Array(CHUNK);
      for (;;) {
        const { bytesRead } = await from.read(buf, 0, CHUNK, null);
        if (bytesRead === 0) break;
        if (total + bytesRead > max) throw sysError("EFBIG", src, `file is over ${max} bytes`); // it grew
        for (let off = 0; off < bytesRead; ) off += (await to.write(buf, off, bytesRead - off, null)).bytesWritten;
        total += bytesRead;
      }
      await to.sync();
    } catch (e) {
      await to.close();
      await unlink(dst).catch(() => {}); // we created it with O_EXCL, so it is ours
      throw e;
    }
    await to.close();
    return total;
  } finally {
    await from.close();
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errCode(e) === "EPERM"; // exists, owned by someone else
  }
}

/** Field 22 (starttime) of a /proc/<pid>/stat line. comm (field 2) may hold spaces and ")". */
export function parseStatStartTime(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const v = stat.slice(close + 1).trim().split(/\s+/)[19]; // [0] is field 3
  return v !== undefined && /^\d+$/.test(v) ? v : null;
}

/** A process's start time in clock ticks since boot, or null if it is gone or /proc is unreadable. */
export async function procStartTime(pid: number): Promise<string | null> {
  try {
    return parseStatStartTime(await readFile(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}

/** "<pid> <starttime>": the start time tells a live holder from a later process that reused its pid. */
const LOCK_TOKEN = /^(\d{1,10}) (\d{1,20})\n?$/;
/** Written in place of our start time when /proc/self/stat cannot be read. Never judged stale. */
const UNKNOWN_START_TIME = "0";

/**
 * A lock is stale when its pid is dead, or alive with another start time (pid reused); its age does
 * not matter. Only an empty or unparsable file (a crash between create and write) is judged by
 * age, after LOCK_UNWRITTEN_STALE_MS. A live pid whose start time cannot be read is respected, and
 * so is a live pid whose lock says start time "0" (its holder could not read its own): unknown.
 */
async function lockIsStale(path: string, mtimeMs: number): Promise<boolean> {
  const text = await readFileNoFollow(path, 64).then((b) => new TextDecoder().decode(b), () => "");
  const m = LOCK_TOKEN.exec(text);
  if (!m) return Date.now() - mtimeMs > LOCK_UNWRITTEN_STALE_MS;
  const pid = Number(m[1]);
  if (!pidAlive(pid)) return true;
  if (m[2] === UNKNOWN_START_TIME) return false;
  const started = await procStartTime(pid);
  return started !== null && started !== m[2];
}

/**
 * Removes the lock at `path` if it is stale. Another waiter may break the same stale lock and take
 * a fresh one between our check and our removal, so the lock is renamed aside and checked to be
 * the inode we judged; if not, it is put back with link(), which never overwrites. Returns true
 * when the caller should retry at once.
 */
async function breakStaleLock(path: string): Promise<boolean> {
  const s = await lstat(path, { bigint: true }).catch(() => null);
  if (!s) return true;
  if (!s.isFile() || !(await lockIsStale(path, Number(s.mtimeMs)))) return false;
  const aside = `${path}.stale-${crypto.randomUUID()}`;
  try {
    await rename(path, aside);
  } catch (e) {
    if (isNotFound(e)) return true;
    throw e;
  }
  const moved = await lstat(aside, { bigint: true });
  if (moved.ino !== s.ino || moved.dev !== s.dev) await link(aside, path).catch(() => {});
  await unlink(aside).catch(() => {});
  return true;
}

/** Locks this process holds, so a signal handler can remove them before we exit. */
const heldLocks = new Map<string, { dev: bigint; ino: bigint }>();

function releaseHeldLocksAndExit(code: number): never {
  for (const [path, id] of heldLocks) {
    try {
      const now = lstatSync(path, { bigint: true });
      if (now.dev === id.dev && now.ino === id.ino) unlinkSync(path); // only the inode we created
    } catch {
      // gone already
    }
  }
  process.exit(code);
}
const onSigint = () => releaseHeldLocksAndExit(130);
const onSigterm = () => releaseHeldLocksAndExit(143);
const onSighup = () => releaseHeldLocksAndExit(129); // the SSH session closed

function trackLock(path: string, id: { dev: bigint; ino: bigint }): void {
  if (heldLocks.size === 0) {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    process.on("SIGHUP", onSighup);
  }
  heldLocks.set(path, id);
}

function untrackLock(path: string): void {
  heldLocks.delete(path);
  if (heldLocks.size === 0) {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
  }
}

async function withLock<T>(path: string, fn: () => Promise<T>, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let fh: Handle;
  for (;;) {
    try {
      fh = await open(path, CREATE_FLAGS, 0o600);
      break;
    } catch (e) {
      if (errCode(e) !== "EEXIST") throw e;
      if (await breakStaleLock(path)) continue;
      if (Date.now() >= deadline) {
        const holder = await readFileNoFollow(path, 64).then((b) => new TextDecoder().decode(b).trim(), () => "");
        throw sysError("EBUSY", path, `another anyone-host is running${holder ? ` (pid ${holder.split(" ")[0]})` : ""}; lock held`);
      }
      await Bun.sleep(LOCK_RETRY_MS);
    }
  }
  let id: { dev: bigint; ino: bigint };
  try {
    const st = await fh.stat({ bigint: true });
    id = { dev: st.dev, ino: st.ino };
    trackLock(path, id);
    await fh.writeFile(`${process.pid} ${(await procStartTime(process.pid)) ?? UNKNOWN_START_TIME}\n`);
    await fh.sync();
  } catch (e) {
    await fh.close();
    await unlink(path).catch(() => {});
    untrackLock(path);
    throw e;
  }
  await fh.close();
  try {
    return await fn();
  } finally {
    const now = await lstat(path, { bigint: true }).catch(() => null);
    if (now && now.ino === id.ino && now.dev === id.dev) await unlink(path).catch(() => {}); // only our own lock
    untrackLock(path);
  }
}

/** Creates each missing component non-recursively and chmods it to exactly `mode`. */
async function mkdirExact(path: string, mode: number): Promise<void> {
  const abs = posix.resolve(path);
  const parts = abs.split("/").filter(Boolean);
  let cur = "";
  for (let i = 0; i < parts.length; i++) {
    cur += `/${parts[i]}`;
    const last = i === parts.length - 1;
    try {
      await mkdir(cur, { mode });
      await chmodNoFollow(cur, mode); // the umask must not win
    } catch (e) {
      if (errCode(e) !== "EEXIST") throw e;
      const s = await stat(cur).catch(() => null); // follows: a symlink to a directory is fine
      if (!s?.isDirectory()) throw sysError(last ? "EEXIST" : "ENOTDIR", path);
    }
  }
}

const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60_000;
/** A grandchild left running may hold the pipes open; we stop reading this long after exit. */
const DEFAULT_DRAIN_GRACE_MS = 2_000;
/** Cap on each of stdout and stderr; the rest is read and dropped so the child never blocks. */
export const MAX_EXEC_OUTPUT_BYTES = 1 << 20;
export const EXEC_TRUNCATED_MARKER = `\n[anyone-host: output truncated at ${MAX_EXEC_OUTPUT_BYTES} bytes]\n`;

/** Every child starts from this, not from our environment, so a caller's env cannot steer apt or nginx. */
const BASE_ENV: Readonly<Record<string, string>> = {
  PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
  LC_ALL: "C",
  LANG: "C",
  HOME: "/root",
};
/** Inherited when set: systemd's journal link, so a child's logs land in the watchdog's journal. */
const INHERITED_ENV = ["JOURNAL_STREAM"] as const;

function execEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { ...BASE_ENV };
  for (const k of INHERITED_ENV) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, ...extra };
}

/** Reads a stream to the end, keeping the first `cap` bytes. cancel() stops it at once. */
function collect(stream: ReadableStream<Uint8Array>, cap: number) {
  const reader = stream.getReader();
  const kept: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  const done = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        const room = cap - size;
        if (value.length > room) truncated = true;
        if (room > 0) {
          const part = value.length > room ? value.subarray(0, room) : value;
          kept.push(part);
          size += part.length;
        }
      }
    } catch {
      // cancelled or the pipe broke: keep what arrived
    }
  })();
  return {
    done,
    cancel: () => reader.cancel().catch(() => {}),
    text(): string {
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const k of kept) {
        bytes.set(k, at);
        at += k.length;
      }
      return new TextDecoder().decode(bytes) + (truncated ? EXEC_TRUNCATED_MARKER : "");
    },
  };
}

export interface RealSysOptions {
  /** SIGTERM to SIGKILL delay after a timeout. Default 5 s; tests shorten it. */
  killGraceMs?: number;
  /** How long output may keep arriving after the child itself exits. Default 2 s. */
  drainGraceMs?: number;
}

function spawn(cmd: string, args: string[], opts: ExecOptions) {
  return Bun.spawn([cmd, ...args], {
    stdin: opts.input !== undefined ? new TextEncoder().encode(opts.input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: execEnv(opts.env),
  });
}

async function exec(cmd: string, args: string[], opts: ExecOptions, cfg: Required<RealSysOptions>): Promise<ExecResult> {
  let proc: ReturnType<typeof spawn>;
  try {
    proc = spawn(cmd, args, opts);
  } catch (e) {
    const message = String((e as Error).message ?? e);
    if (errCode(e) === "ENOENT") return { code: 127, stdout: "", stderr: message, timedOut: false };
    if (errCode(e) === "EACCES") return { code: 126, stdout: "", stderr: message, timedOut: false };
    throw e;
  }
  const out = collect(proc.stdout, MAX_EXEC_OUTPUT_BYTES);
  const err = collect(proc.stderr, MAX_EXEC_OUTPUT_BYTES);
  const timers: ReturnType<typeof setTimeout>[] = [];
  let settled = false;
  const after = <T>(ms: number, value: T) =>
    new Promise<T>((r) => {
      if (!settled) timers.push(setTimeout(() => r(value), ms)); // none once we have returned
    });
  try {
    // The deadline covers the reads too: a background grandchild can hold the pipes open after exit.
    const finished = Promise.all([out.done, err.done, proc.exited]).then(() => "done" as const);
    // Once the child itself has exited, its output gets DRAIN_GRACE_MS more, then the readers stop.
    const drained = proc.exited.then(() => after(cfg.drainGraceMs, "drained" as const));
    const winner = await Promise.race([finished, drained, after(opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, "timeout" as const)]);
    if (winner !== "timeout") {
      if (winner === "drained") await Promise.all([out.cancel(), err.cancel()]);
      return { code: exitCodeOf(proc), stdout: out.text(), stderr: err.text(), timedOut: false };
    }

    const kill = (sig: "SIGTERM" | "SIGKILL") => {
      try {
        proc.kill(sig);
      } catch {
        // already gone
      }
    };
    kill("SIGTERM"); // the direct child only; descendants are not killed
    await Promise.all([out.cancel(), err.cancel()]);
    if ((await Promise.race([proc.exited.then(() => "exited" as const), after(cfg.killGraceMs, "late" as const)])) === "late") {
      kill("SIGKILL");
      await Promise.race([proc.exited, after(1_000, null)]); // SIGKILL is prompt; never hang on a stuck child
    }
    return { code: 124, stdout: out.text(), stderr: err.text(), timedOut: true };
  } finally {
    settled = true;
    for (const t of timers) clearTimeout(t); // no stray timer keeps the CLI alive
  }
}

/** The exit code, or 128 + the signal number for a child killed by a signal, as a shell reports it. */
function exitCodeOf(proc: { exitCode: number | null; signalCode: string | null }): number {
  if (proc.exitCode !== null) return proc.exitCode;
  const n = proc.signalCode ? (osConstants.signals as Record<string, number | undefined>)[proc.signalCode] : undefined;
  return n !== undefined ? 128 + n : 1;
}

function fileType(s: Stats): FileInfo["type"] {
  if (s.isSymbolicLink()) return "symlink";
  if (s.isDirectory()) return "dir";
  if (s.isFile()) return "file";
  return "other";
}

export function createRealSys(options: RealSysOptions = {}): Sys {
  const cfg: Required<RealSysOptions> = {
    killGraceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
    drainGraceMs: options.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS,
  };
  return { ...fsSys, exec: (cmd, args, opts = {}) => exec(cmd, args, opts, cfg) };
}

const fsSys: Omit<Sys, "exec"> = {

  async readFile(path) {
    return new Uint8Array(await readFile(path));
  },

  async writeFile(path, data, mode, opts = {}) {
    const fh = await open(path, opts.exclusive ? CREATE_FLAGS : WRITE_FLAGS, mode); // ELOOP on a symlink, EISDIR on a directory
    try {
      if (!(await fh.stat()).isFile()) throw sysError("EINVAL", path, "not a regular file");
      await fh.chmod(mode); // the umask and an existing file's mode must not win
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
  },

  readFileNoFollow: (path, { maxBytes, within }) => readFileNoFollow(path, maxBytes, within),

  async createFile(path, mode): Promise<FileWriter> {
    const fh = await open(path, CREATE_FLAGS, mode); // EEXIST for anything already there
    let open_ = true;
    const closeOnce = async () => {
      if (open_) {
        open_ = false;
        await fh.close();
      }
    };
    try {
      await fh.chmod(mode); // the umask must not win
    } catch (e) {
      await closeOnce().catch(() => {});
      await unlink(path).catch(() => {});
      throw e;
    }
    return {
      async write(chunk) {
        for (let off = 0; off < chunk.length; ) off += (await fh.write(chunk, off, chunk.length - off, null)).bytesWritten;
      },
      async close() {
        await fh.sync();
        await closeOnce();
      },
      async abort() {
        await closeOnce().catch(() => {});
        await unlink(path).catch(() => {}); // we created it with O_EXCL, so it is ours
      },
    };
  },
  copyFileNoFollow,
  realpath: (path) => realpath(path),

  async fsyncDir(path) {
    const fh = await open(path, O_RDONLY | O_DIRECTORY);
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  },

  withLock: (path, fn, opts = {}) => withLock(path, fn, opts.timeoutMs),

  mkdir: (path, mode) => mkdirExact(path, mode),

  async exists(path) {
    try {
      await lstat(path);
      return true;
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
  },

  async stat(path) {
    try {
      const s = await lstat(path);
      return { type: fileType(s), size: Number(s.size), mode: Number(s.mode) & 0o7777, uid: Number(s.uid), gid: Number(s.gid) };
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  },

  async readdir(path) {
    return (await readdir(path)).sort();
  },

  rename: (from, to) => rename(from, to),

  async rm(path, opts = {}) {
    let s: Stats;
    try {
      s = await lstat(path);
    } catch (e) {
      if (isNotFound(e)) return;
      throw e;
    }
    if (s.isDirectory() && !opts.recursive) await rmdir(path); // ENOTEMPTY unless empty
    else await rm(path, { recursive: opts.recursive ?? false, force: true });
  },

  chmod: (path, mode) => chmodNoFollow(path, mode),

  async chown(path, uid, gid) {
    if ((await lstat(path)).isSymbolicLink()) throw sysError("ELOOP", path, "refusing to chown a symlink");
    await lchown(path, uid, gid); // never follows, even if the path is swapped after the lstat
  },
  symlink: (target, path) => symlink(target, path),
  link: (existing, newPath) => link(existing, newPath),
  readlink: (path) => readlink(path),
  now: () => Date.now(),
};

export const realSys: Sys = createRealSys();
