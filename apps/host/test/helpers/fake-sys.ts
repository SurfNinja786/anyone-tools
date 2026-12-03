import { posix } from "node:path";
import { DEFAULT_LOCK_TIMEOUT_MS, HARD_LINK_REFUSED, sysError, type ExecOptions, type ExecResult, type FileInfo, type FileWriter, type Sys } from "../../src/sys";

type Node =
  | { kind: "file"; data: Uint8Array; mode: number; uid: number; gid: number }
  | { kind: "dir"; mode: number; uid: number; gid: number }
  | { kind: "symlink"; target: string };

export interface ExecCall {
  cmd: string;
  args: string[];
  opts?: ExecOptions;
}
export type ExecHandler = (cmd: string, args: string[], opts?: ExecOptions) => ExecResult | undefined;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Same shape as realSys's errors (see sysError in src/sys.ts). */
const fsError = (code: string, path: string) => sysError(code, path);

function norm(p: string): string {
  if (!p.startsWith("/")) throw new Error(`FakeSys needs absolute paths, got ${p}`);
  const n = posix.normalize(p);
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

/** In-memory Sys: a path → node map, scripted exec, and a manual clock. */
export class FakeSys implements Sys {
  readonly nodes = new Map<string, Node>();
  readonly calls: ExecCall[] = [];
  /** Every directory passed to fsyncDir, in order. */
  readonly syncedDirs: string[] = [];
  private handlers: ExecHandler[] = [];
  clock: number;

  constructor(opts: { now?: number } = {}) {
    this.clock = opts.now ?? Date.UTC(2026, 10, 28, 12, 0, 0);
    this.nodes.set("/", { kind: "dir", mode: 0o755, uid: 0, gid: 0 });
    this.nodes.set("/run", { kind: "dir", mode: 0o755, uid: 0, gid: 0 }); // as on any systemd host; RUN_DIR (/run/anyone-host) is not pre-created
  }

  // ---- test helpers ----

  /** The newest handler that returns a result wins; unhandled commands exit 0 with no output. */
  onExec(h: ExecHandler): this {
    this.handlers.unshift(h);
    return this;
  }
  seedFile(path: string, content: string | Uint8Array, mode = 0o644): this {
    this.ensureParents(path);
    const data = typeof content === "string" ? enc.encode(content) : content;
    this.nodes.set(norm(path), { kind: "file", data, mode, uid: 0, gid: 0 });
    return this;
  }
  seedDir(path: string, mode = 0o755): this {
    this.ensureParents(path);
    if (!this.nodes.has(norm(path))) this.nodes.set(norm(path), { kind: "dir", mode, uid: 0, gid: 0 });
    return this;
  }
  seedLink(path: string, target: string): this {
    this.ensureParents(path);
    this.nodes.set(norm(path), { kind: "symlink", target });
    return this;
  }
  text(path: string): string {
    const n = this.nodes.get(norm(path));
    if (!n || n.kind !== "file") throw new Error(`not a file: ${path}`);
    return dec.decode(n.data);
  }
  node(path: string): Node | undefined {
    return this.nodes.get(norm(path));
  }
  commands(): string[] {
    return this.calls.map((c) => [c.cmd, ...c.args].join(" "));
  }
  /** All paths, sorted: snapshot it to assert "nothing changed". */
  paths(): string[] {
    return [...this.nodes.keys()].sort();
  }
  advance(ms: number): void {
    this.clock += ms;
  }

  private ensureParents(path: string): void {
    const missing: string[] = [];
    let d = posix.dirname(norm(path));
    while (!this.nodes.has(d)) {
      missing.push(d);
      d = posix.dirname(d);
    }
    for (const p of missing.reverse()) this.nodes.set(p, { kind: "dir", mode: 0o755, uid: 0, gid: 0 });
  }
  private descendants(path: string): string[] {
    const prefix = path === "/" ? "/" : `${path}/`;
    return [...this.nodes.keys()].filter((k) => k !== path && k.startsWith(prefix));
  }

  /**
   * Walks `path` one component at a time the way the kernel does: symlinks in parent directories
   * are always followed, the last component only when `followLast`. More than 40 links gives ELOOP.
   * Returns the real key of the last component, which may not exist. Throws ENOENT or ENOTDIR for
   * a missing or non-directory parent.
   */
  resolve(path: string, followLast: boolean): string {
    let hops = 0;
    const walk = (p: string, follow: boolean): string => {
      const parts = norm(p).split("/").filter(Boolean);
      let cur = "/";
      for (let i = 0; i < parts.length; i++) {
        const last = i === parts.length - 1;
        const next = cur === "/" ? `/${parts[i]}` : `${cur}/${parts[i]}`;
        const n = this.nodes.get(next);
        if (n?.kind === "symlink" && (!last || follow)) {
          if (++hops > 40) throw fsError("ELOOP", path);
          cur = walk(posix.resolve(cur, n.target), true);
        } else cur = next;
        if (!last) {
          const d = this.nodes.get(cur);
          if (!d) throw fsError("ENOENT", path);
          if (d.kind !== "dir") throw fsError("ENOTDIR", path);
        }
      }
      return cur;
    };
    return walk(path, followLast);
  }
  /** The resolved key and node of an existing path; ENOENT when missing. */
  private lookup(path: string, followLast: boolean): [string, Node] {
    const key = this.resolve(path, followLast);
    const n = this.nodes.get(key);
    if (!n) throw fsError("ENOENT", path);
    return [key, n];
  }
  /** The resolved key for a path about to be created or replaced: its parent must be a directory. */
  private target(path: string): string {
    const key = this.resolve(path, false);
    if (key !== "/") {
      const parent = this.nodes.get(posix.dirname(key));
      if (!parent) throw fsError("ENOENT", path);
      if (parent.kind !== "dir") throw fsError("ENOTDIR", path);
    }
    return key;
  }

  // ---- Sys ----

  async exec(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult> {
    this.calls.push({ cmd, args, opts });
    for (const h of this.handlers) {
      const r = h(cmd, args, opts);
      if (r) return r;
    }
    return { code: 0, stdout: "", stderr: "" };
  }

  async readFile(path: string): Promise<Uint8Array> {
    const [, n] = this.lookup(path, true);
    if (n.kind === "dir") throw fsError("EISDIR", path);
    if (n.kind !== "file") throw fsError("ENOENT", path);
    return n.data.slice();
  }

  async writeFile(path: string, data: string | Uint8Array, mode: number, opts: { exclusive?: boolean } = {}): Promise<void> {
    const key = this.target(path);
    const existing = this.nodes.get(key);
    if (existing && opts.exclusive) throw fsError("EEXIST", path);
    if (existing?.kind === "symlink") throw fsError("ELOOP", path);
    if (existing?.kind === "dir") throw fsError("EISDIR", path);
    const bytes = typeof data === "string" ? enc.encode(data) : data.slice();
    if (existing) {
      existing.data = bytes; // same inode: owner kept, mode replaced
      existing.mode = mode;
    } else this.nodes.set(key, { kind: "file", data: bytes, mode, uid: 0, gid: 0 });
  }

  /** Hard links share one node object (see link), so the link count is how many paths hold it. */
  private nlink(n: Node): number {
    let count = 0;
    for (const v of this.nodes.values()) if (v === n) count++;
    return count;
  }

  /** Like realSys: the resolved key must be `within` joined with the path's part below it. */
  private checkWithin(path: string, key: string, within: string | undefined): void {
    if (within === undefined) return;
    const root = norm(within);
    const rel = posix.relative(root, norm(path));
    if (rel === "" || rel === ".." || rel.startsWith("../") || key !== posix.join(root, rel)) throw fsError("EXDEV", path);
  }

  private regularNoFollow(path: string, within?: string): Extract<Node, { kind: "file" }> {
    const [key, n] = this.lookup(path, false);
    if (n.kind === "symlink") throw fsError("ELOOP", path);
    if (n.kind === "dir") throw fsError("EISDIR", path);
    this.checkWithin(path, key, within);
    return n;
  }

  async readFileNoFollow(path: string, opts: { maxBytes: number; within?: string }): Promise<Uint8Array> {
    const n = this.regularNoFollow(path, opts.within);
    if (n.data.length > opts.maxBytes) throw fsError("EFBIG", path);
    return n.data.slice();
  }

  async copyFileNoFollow(
    src: string,
    dst: string,
    mode: number,
    opts: { within?: string; maxBytes?: number; owner?: number } = {},
  ): Promise<number> {
    const n = this.regularNoFollow(src, opts.within);
    if (opts.owner !== undefined && n.uid !== opts.owner && (this.nlink(n) > 1 || (n.mode & 0o004) === 0)) {
      throw sysError("EPERM", src, HARD_LINK_REFUSED);
    }
    if (opts.maxBytes !== undefined && n.data.length > opts.maxBytes) throw fsError("EFBIG", src);
    const key = this.target(dst);
    if (this.nodes.has(key)) throw fsError("EEXIST", dst);
    this.nodes.set(key, { kind: "file", data: n.data.slice(), mode, uid: 0, gid: 0 });
    return n.data.length;
  }

  async realpath(path: string): Promise<string> {
    const [key] = this.lookup(path, true);
    return key;
  }

  async fsyncDir(path: string): Promise<void> {
    const [, n] = this.lookup(path, true);
    if (n.kind !== "dir") throw fsError("ENOTDIR", path);
    this.syncedDirs.push(norm(path));
  }

  async createFile(path: string, mode: number): Promise<FileWriter> {
    await this.writeFile(path, new Uint8Array(0), mode, { exclusive: true });
    const key = this.resolve(path, false);
    const node = this.nodes.get(key);
    return {
      write: async (chunk) => {
        if (node?.kind !== "file" || this.nodes.get(key) !== node) throw fsError("EBADF", path);
        const next = new Uint8Array(node.data.length + chunk.length);
        next.set(node.data);
        next.set(chunk, node.data.length);
        node.data = next;
      },
      close: async () => {},
      abort: async () => {
        if (this.nodes.get(key) === node) this.nodes.delete(key);
      },
    };
  }

  /** Like realSys: an exclusive lock file holding a pid, polled every 5 ms (real time). Never stale. */
  async withLock<T>(path: string, fn: () => Promise<T>, opts: { timeoutMs?: number } = {}): Promise<T> {
    const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
    for (;;) {
      try {
        await this.writeFile(path, `${process.pid}\n`, 0o600, { exclusive: true });
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== "EEXIST") throw e;
        if (Date.now() >= deadline) throw fsError("EBUSY", path);
        await new Promise((r) => setTimeout(r, 5));
      }
    }
    const mine = this.nodes.get(this.resolve(path, false));
    try {
      return await fn();
    } finally {
      const key = this.resolve(path, false);
      if (this.nodes.get(key) === mine) this.nodes.delete(key);
    }
  }

  async mkdir(path: string, mode: number): Promise<void> {
    const parts = norm(path).split("/").filter(Boolean);
    let cur = "";
    for (let i = 0; i < parts.length; i++) {
      cur += `/${parts[i]}`;
      const last = i === parts.length - 1;
      let key: string;
      try {
        key = this.resolve(cur, true);
      } catch (e) {
        if ((e as { code?: string }).code === "ELOOP") throw fsError(last ? "EEXIST" : "ENOTDIR", path);
        throw e;
      }
      const n = this.nodes.get(key);
      if (!n) {
        if (this.nodes.get(cur)?.kind === "symlink") throw fsError(last ? "EEXIST" : "ENOTDIR", path); // dangling link, as real mkdir sees it
        this.nodes.set(key, { kind: "dir", mode, uid: 0, gid: 0 });
      } else if (n.kind !== "dir") throw fsError(last ? "EEXIST" : "ENOTDIR", path);
    }
  }

  async exists(path: string): Promise<boolean> {
    try {
      return this.nodes.has(this.resolve(path, false));
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return false;
      throw e;
    }
  }

  async stat(path: string): Promise<FileInfo | null> {
    let n: Node | undefined;
    try {
      n = this.nodes.get(this.resolve(path, false));
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return null;
      throw e;
    }
    if (!n) return null;
    if (n.kind === "file") return { type: "file", size: n.data.length, mode: n.mode, uid: n.uid, gid: n.gid };
    if (n.kind === "dir") return { type: "dir", size: 0, mode: n.mode, uid: n.uid, gid: n.gid };
    return { type: "symlink", size: n.target.length, mode: 0o777, uid: 0, gid: 0 };
  }

  async readdir(path: string): Promise<string[]> {
    const [key, n] = this.lookup(path, true);
    if (n.kind !== "dir") throw fsError("ENOTDIR", path);
    return [...this.nodes.keys()]
      .filter((k) => k !== key && posix.dirname(k) === key)
      .map((k) => posix.basename(k))
      .sort();
  }

  async rename(from: string, to: string): Promise<void> {
    const [src, n] = this.lookup(from, false);
    const dst = this.target(to);
    if (src === dst) return;
    if (n.kind === "dir" && dst.startsWith(`${src}/`)) throw fsError("EINVAL", to);
    const existing = this.nodes.get(dst);
    if (existing?.kind === "dir") {
      if (n.kind !== "dir") throw fsError("EISDIR", to);
      if (this.descendants(dst).length > 0) throw fsError("ENOTEMPTY", to);
    } else if (existing && n.kind === "dir") throw fsError("ENOTDIR", to);
    const moved = [src, ...(n.kind === "dir" ? this.descendants(src) : [])];
    const entries = moved.map((k) => [k, this.nodes.get(k)!] as const);
    for (const k of moved) this.nodes.delete(k);
    this.nodes.delete(dst);
    for (const [k, v] of entries) this.nodes.set(dst + k.slice(src.length), v);
  }

  async rm(path: string, opts: { recursive?: boolean } = {}): Promise<void> {
    let p: string;
    try {
      p = this.resolve(path, false);
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return;
      throw e;
    }
    const n = this.nodes.get(p);
    if (!n) return;
    const below = n.kind === "dir" ? this.descendants(p) : [];
    if (below.length > 0 && !opts.recursive) throw fsError("ENOTEMPTY", path);
    for (const k of [p, ...below]) this.nodes.delete(k);
  }

  async chmod(path: string, mode: number): Promise<void> {
    const [, n] = this.lookup(path, false);
    if (n.kind === "symlink") throw fsError("ELOOP", path);
    n.mode = mode;
  }

  async chown(path: string, uid: number, gid: number): Promise<void> {
    const [, n] = this.lookup(path, false);
    if (n.kind === "symlink") throw fsError("ELOOP", path);
    n.uid = uid;
    n.gid = gid;
  }

  async symlink(target: string, path: string): Promise<void> {
    const p = this.target(path);
    if (this.nodes.has(p)) throw fsError("EEXIST", path);
    this.nodes.set(p, { kind: "symlink", target });
  }

  /** The same Node object under two keys, like a hard link: writes through either name show in both. */
  async link(existing: string, newPath: string): Promise<void> {
    const [, n] = this.lookup(existing, false);
    if (n.kind === "dir") throw fsError("EPERM", existing);
    const p = this.target(newPath);
    if (this.nodes.has(p)) throw fsError("EEXIST", newPath);
    this.nodes.set(p, n);
  }

  async readlink(path: string): Promise<string> {
    const [, n] = this.lookup(path, false);
    if (n.kind !== "symlink") throw fsError("EINVAL", path);
    return n.target;
  }

  now(): number {
    return this.clock;
  }
}

/** A sleep that advances the fake clock instantly. */
export function fakeSleep(sys: FakeSys): (ms: number) => Promise<void> {
  return async (ms) => {
    sys.advance(ms);
  };
}
