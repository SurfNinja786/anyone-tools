import { constants, type Stats } from "node:fs";
import { chmod, lchown, link, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, rmdir, stat, symlink, unlink } from "node:fs/promises";
import { posix } from "node:path";
import { isNotFound, sysError, type ExecOptions, type ExecResult, type FileInfo, type Sys } from "./sys";

const { O_WRONLY, O_RDONLY, O_CREAT, O_TRUNC, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = constants;
/** O_NONBLOCK so a FIFO planted at the path cannot hang us; it has no effect on regular files. */
const WRITE_FLAGS = O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_NONBLOCK;
const CREATE_FLAGS = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK;
const READ_FLAGS = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
const CHUNK = 65_536;

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 50;
const LOCK_STALE_MS = 60 * 60_000;

const errCode = (e: unknown): unknown => (e as { code?: unknown })?.code;

/**
 * chmod without following a symlink: lstat refuses a link, then the mode is set through an
 * O_NOFOLLOW descriptor checked to be the same inode, so a swap after the lstat cannot redirect
 * it. Paths that cannot be opened for reading (a socket, no read permission as non-root) fall
 * back to a path chmod after the lstat check.
 */
async function chmodNoFollow(path: string, mode: number): Promise<void> {
  const before = await lstat(path);
  if (before.isSymbolicLink()) throw sysError("ELOOP", path, "refusing to chmod a symlink");
  let fh;
  try {
    fh = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (e) {
    if (["EACCES", "EPERM", "ENXIO", "EOPNOTSUPP"].includes(errCode(e) as string)) return chmod(path, mode);
    throw e;
  }
  try {
    const now = await fh.stat();
    if (now.ino !== before.ino || now.dev !== before.dev) throw sysError("EAGAIN", path, "path changed during chmod");
    await fh.chmod(mode);
  } finally {
    await fh.close();
  }
}

type Handle = Awaited<ReturnType<typeof open>>;

/** Opens `path` O_NOFOLLOW for reading and requires a regular file. */
async function openRegularNoFollow(path: string): Promise<{ fh: Handle; size: number }> {
  const fh = await open(path, READ_FLAGS); // ELOOP on a symlink
  try {
    const s = await fh.stat();
    if (s.isDirectory()) throw sysError("EISDIR", path, "is a directory");
    if (!s.isFile()) throw sysError("EINVAL", path, "not a regular file");
    return { fh, size: Number(s.size) };
  } catch (e) {
    await fh.close();
    throw e;
  }
}

async function readFileNoFollow(path: string, maxBytes: number): Promise<Uint8Array> {
  const { fh, size } = await openRegularNoFollow(path);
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

async function copyFileNoFollow(src: string, dst: string, mode: number): Promise<number> {
  const { fh: from } = await openRegularNoFollow(src);
  try {
    const to = await open(dst, CREATE_FLAGS, mode); // EEXIST for anything already there
    let total = 0;
    try {
      await to.chmod(mode);
      const buf = new Uint8Array(CHUNK);
      for (;;) {
        const { bytesRead } = await from.read(buf, 0, CHUNK, null);
        if (bytesRead === 0) break;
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

/**
 * Removes the lock at `path` if it is stale: a regular file over an hour old whose pid is dead
 * (or never got written). It is renamed aside first and checked to be the same inode, so a lock
 * another process took meanwhile is put back (link, which never overwrites) instead of deleted.
 * Returns true when the caller should retry at once.
 */
async function breakStaleLock(path: string): Promise<boolean> {
  const s = await lstat(path).catch(() => null);
  if (!s) return true;
  if (!s.isFile() || Date.now() - s.mtimeMs < LOCK_STALE_MS) return false;
  const text = await readFileNoFollow(path, 64).then((b) => new TextDecoder().decode(b), () => "");
  const pid = /^\d{1,10}$/.test(text.trim()) ? Number(text.trim()) : 0;
  if (pid > 0 && pidAlive(pid)) return false;
  const aside = `${path}.stale-${crypto.randomUUID()}`;
  try {
    await rename(path, aside);
  } catch (e) {
    if (isNotFound(e)) return true;
    throw e;
  }
  const moved = await lstat(aside);
  if (moved.ino !== s.ino || moved.dev !== s.dev) {
    await link(aside, path).catch(() => {}); // a fresh lock: put it back
    await unlink(aside).catch(() => {});
    return false;
  }
  await unlink(aside);
  return true;
}

async function withLock<T>(path: string, fn: () => Promise<T>, timeoutMs = LOCK_TIMEOUT_MS): Promise<T> {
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
        throw sysError("EBUSY", path, `another anyone-host is running${holder ? ` (pid ${holder})` : ""}; lock held`);
      }
      await Bun.sleep(LOCK_RETRY_MS);
    }
  }
  let ino: number | bigint;
  try {
    await fh.writeFile(`${process.pid}\n`);
    await fh.sync();
    ino = (await fh.stat()).ino;
  } catch (e) {
    await fh.close();
    await unlink(path).catch(() => {});
    throw e;
  }
  await fh.close();
  try {
    return await fn();
  } finally {
    const now = await lstat(path).catch(() => null);
    if (now && now.ino === ino) await unlink(path).catch(() => {}); // only our own lock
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

function spawn(cmd: string, args: string[], opts: ExecOptions) {
  return Bun.spawn([cmd, ...args], {
    stdin: opts.input !== undefined ? new TextEncoder().encode(opts.input) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...opts.env },
    timeout: opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
  });
}

function fileType(s: Stats): FileInfo["type"] {
  if (s.isSymbolicLink()) return "symlink";
  if (s.isDirectory()) return "dir";
  if (s.isFile()) return "file";
  return "other";
}

export const realSys: Sys = {
  async exec(cmd, args, opts = {}): Promise<ExecResult> {
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(cmd, args, opts); // a missing program throws ENOENT here
    } catch (e) {
      return { code: 127, stdout: "", stderr: String((e as Error).message ?? e) };
    }
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  },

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

  readFileNoFollow: (path, { maxBytes }) => readFileNoFollow(path, maxBytes),
  copyFileNoFollow,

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
  readlink: (path) => readlink(path),
  now: () => Date.now(),
};
