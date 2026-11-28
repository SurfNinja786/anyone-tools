import { posix } from "node:path";
import type { ExecOptions, ExecResult, FileInfo, Sys } from "../../src/sys";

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

function fsError(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

function norm(p: string): string {
  if (!p.startsWith("/")) throw new Error(`FakeSys needs absolute paths, got ${p}`);
  const n = posix.normalize(p);
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

/** In-memory Sys: a path → node map, scripted exec, and a manual clock. */
export class FakeSys implements Sys {
  readonly nodes = new Map<string, Node>();
  readonly calls: ExecCall[] = [];
  private handlers: ExecHandler[] = [];
  clock: number;

  constructor(opts: { now?: number } = {}) {
    this.clock = opts.now ?? Date.UTC(2026, 10, 28, 12, 0, 0);
    this.nodes.set("/", { kind: "dir", mode: 0o755, uid: 0, gid: 0 });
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
  private requireParent(path: string): void {
    const parent = this.nodes.get(posix.dirname(path));
    if (!parent) throw fsError("ENOENT", path);
    if (parent.kind !== "dir") throw fsError("ENOTDIR", path);
  }
  private descendants(path: string): string[] {
    const prefix = path === "/" ? "/" : `${path}/`;
    return [...this.nodes.keys()].filter((k) => k !== path && k.startsWith(prefix));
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
    const p = norm(path);
    let n = this.nodes.get(p);
    if (n?.kind === "symlink") n = this.nodes.get(norm(posix.resolve(posix.dirname(p), n.target)));
    if (!n) throw fsError("ENOENT", path);
    if (n.kind === "dir") throw fsError("EISDIR", path);
    if (n.kind !== "file") throw fsError("ENOENT", path);
    return n.data.slice();
  }

  async writeFile(path: string, data: string | Uint8Array, mode: number): Promise<void> {
    const p = norm(path);
    this.requireParent(p);
    if (this.nodes.get(p)?.kind === "dir") throw fsError("EISDIR", path);
    const bytes = typeof data === "string" ? enc.encode(data) : data.slice();
    this.nodes.set(p, { kind: "file", data: bytes, mode, uid: 0, gid: 0 });
  }

  async mkdir(path: string, mode: number): Promise<void> {
    const p = norm(path);
    const n = this.nodes.get(p);
    if (n) {
      if (n.kind === "dir") return;
      throw fsError("EEXIST", path);
    }
    this.ensureParents(p);
    this.nodes.set(p, { kind: "dir", mode, uid: 0, gid: 0 });
  }

  async exists(path: string): Promise<boolean> {
    return this.nodes.has(norm(path));
  }

  async stat(path: string): Promise<FileInfo | null> {
    const n = this.nodes.get(norm(path));
    if (!n) return null;
    if (n.kind === "file") return { type: "file", size: n.data.length, mode: n.mode, uid: n.uid, gid: n.gid };
    if (n.kind === "dir") return { type: "dir", size: 0, mode: n.mode, uid: n.uid, gid: n.gid };
    return { type: "symlink", size: n.target.length, mode: 0o777, uid: 0, gid: 0 };
  }

  async readdir(path: string): Promise<string[]> {
    const p = norm(path);
    const n = this.nodes.get(p);
    if (!n) throw fsError("ENOENT", path);
    if (n.kind !== "dir") throw fsError("ENOTDIR", path);
    return [...this.nodes.keys()]
      .filter((k) => k !== p && posix.dirname(k) === p)
      .map((k) => posix.basename(k))
      .sort();
  }

  async rename(from: string, to: string): Promise<void> {
    const src = norm(from);
    const dst = norm(to);
    const n = this.nodes.get(src);
    if (!n) throw fsError("ENOENT", from);
    this.requireParent(dst);
    const existing = this.nodes.get(dst);
    if (existing?.kind === "dir") {
      if (n.kind !== "dir") throw fsError("EISDIR", to);
      if (this.descendants(dst).length > 0) throw fsError("ENOTEMPTY", to);
    }
    const moved = [src, ...this.descendants(src)];
    const entries = moved.map((k) => [k, this.nodes.get(k)!] as const);
    for (const k of moved) this.nodes.delete(k);
    this.nodes.delete(dst);
    for (const [k, v] of entries) this.nodes.set(dst + k.slice(src.length), v);
  }

  async rm(path: string, opts: { recursive?: boolean } = {}): Promise<void> {
    const p = norm(path);
    const n = this.nodes.get(p);
    if (!n) return;
    const below = this.descendants(p);
    if (n.kind === "dir" && below.length > 0 && !opts.recursive) throw fsError("ENOTEMPTY", path);
    for (const k of [p, ...below]) this.nodes.delete(k);
  }

  async chmod(path: string, mode: number): Promise<void> {
    const n = this.nodes.get(norm(path));
    if (!n) throw fsError("ENOENT", path);
    if (n.kind !== "symlink") n.mode = mode;
  }

  async chown(path: string, uid: number, gid: number): Promise<void> {
    const n = this.nodes.get(norm(path));
    if (!n) throw fsError("ENOENT", path);
    if (n.kind !== "symlink") {
      n.uid = uid;
      n.gid = gid;
    }
  }

  async symlink(target: string, path: string): Promise<void> {
    const p = norm(path);
    this.requireParent(p);
    if (this.nodes.has(p)) throw fsError("EEXIST", path);
    this.nodes.set(p, { kind: "symlink", target });
  }

  async readlink(path: string): Promise<string> {
    const n = this.nodes.get(norm(path));
    if (!n) throw fsError("ENOENT", path);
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
