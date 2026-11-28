import { constants, type Stats } from "node:fs";
import { chmod, lchown, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, rmdir, stat, symlink } from "node:fs/promises";
import { posix } from "node:path";
import { isNotFound, sysError, type ExecOptions, type ExecResult, type FileInfo, type Sys } from "./sys";

const { O_WRONLY, O_RDONLY, O_CREAT, O_TRUNC, O_NOFOLLOW, O_NONBLOCK } = constants;
/** O_NONBLOCK so a FIFO planted at the path cannot hang us; it has no effect on regular files. */
const WRITE_FLAGS = O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_NONBLOCK;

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

  async writeFile(path, data, mode) {
    const fh = await open(path, WRITE_FLAGS, mode); // ELOOP on a symlink, EISDIR on a directory
    try {
      if (!(await fh.stat()).isFile()) throw sysError("EINVAL", path, "not a regular file");
      await fh.chmod(mode); // the umask and an existing file's mode must not win
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
  },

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
