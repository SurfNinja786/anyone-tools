import type { Stats } from "node:fs";
import { chmod, chown, lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { isNotFound, type ExecOptions, type ExecResult, type FileInfo, type Sys } from "./sys";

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
    await writeFile(path, data, { mode });
    await chmod(path, mode); // the umask and an existing file's mode must not win
  },

  async mkdir(path, mode) {
    const existed = await lstat(path).then(
      () => true,
      () => false,
    );
    await mkdir(path, { recursive: true, mode });
    if (!existed) await chmod(path, mode);
  },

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
    await rm(path, { recursive: opts.recursive ?? false, force: true });
  },

  chmod: (path, mode) => chmod(path, mode),
  chown: (path, uid, gid) => chown(path, uid, gid),
  symlink: (target, path) => symlink(target, path),
  readlink: (path) => readlink(path),
  now: () => Date.now(),
};
