import { sanitizeLogLine } from "@anyone-tools/common";
import { posix } from "node:path";
import type { Sys } from "../sys";

export interface WalkEntry {
  /** Path relative to the root, "/"-separated. */
  rel: string;
  kind: "file" | "dir" | "symlink";
  size: number;
  /** The link text, for symlinks. */
  target?: string;
}

export interface WalkLimits {
  maxFiles: number;
  maxBytes: number;
  maxDepth: number;
}

/** A static site bigger than this is almost certainly a mistake (a home folder, a video archive). */
export const DEFAULT_LIMITS: WalkLimits = { maxFiles: 20_000, maxBytes: 1024 * 1024 * 1024, maxDepth: 32 };

export class WalkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalkError";
  }
}

/**
 * A file, or a folder above it, was swapped, removed, grew past its limit or turned into a
 * symlink after the walk: the readers refuse it (ELOOP, EXDEV, EFBIG, ...) and nothing is published.
 */
export class SourceChangedError extends WalkError {
  /** The reader's error code (ELOOP, EXDEV, EFBIG, ...), or "ECHANGED" for a size that differs from the walk's. */
  constructor(
    rel: string,
    readonly code: string,
  ) {
    super(`${sanitizeLogLine(rel)} changed while anyone-host was reading the folder, or is not safe to read. Nothing was published; try again.`);
    this.name = "SourceChangedError";
  }
}

const CHANGED_CODES = new Set(["ELOOP", "EXDEV", "EFBIG", "ENOENT", "ENOTDIR", "EISDIR", "EINVAL"]);

/** Maps a read or copy error for `rel` to SourceChangedError when it means "the folder changed"; other errors pass through. */
export function asSourceChanged(e: unknown, rel: string): Error {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && CHANGED_CODES.has(code)) return new SourceChangedError(rel, code);
  return e instanceof Error ? e : new Error(String(e));
}

/** The resolved source folder and its entries: scan and publish must use this same pair. */
export interface SourceTree {
  /** From sys.realpath, computed once; every file path is posix.join(root, rel). */
  root: string;
  entries: WalkEntry[];
}

/** Resolves `src` once with realpath (a symlinked folder is followed here, and only here), then walks it. */
export async function walkSource(sys: Sys, src: string, limits: WalkLimits = DEFAULT_LIMITS): Promise<SourceTree> {
  let root: string;
  try {
    root = await sys.realpath(src);
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new WalkError(`${src} is not a folder`);
    throw e;
  }
  if ((await sys.stat(root))?.type !== "dir") throw new WalkError(`${src} is not a folder`);
  return { root, entries: await walkTree(sys, root, limits) };
}

/** The shortest path prefix whose last segment starts with ".", or null. Such entries are never published. */
export function dotAncestor(rel: string): string | null {
  const parts = rel.split("/");
  const i = parts.findIndex((p) => p.startsWith("."));
  return i < 0 ? null : parts.slice(0, i + 1).join("/");
}

/**
 * Every entry under `root`, depth-first in sorted order. Never follows symlinks; `root` itself must
 * be a real folder (pass the resolved root from walkSource). A dot folder is listed but not entered.
 */
export async function walkTree(sys: Sys, root: string, limits: WalkLimits = DEFAULT_LIMITS): Promise<WalkEntry[]> {
  const info = await sys.stat(root);
  if (info?.type !== "dir") throw new WalkError(`${root} is not a folder`);
  const out: WalkEntry[] = [];
  let bytes = 0;
  const visit = async (dirRel: string, depth: number): Promise<void> => {
    if (depth > limits.maxDepth) throw new WalkError(`folders are nested more than ${limits.maxDepth} deep under ${root}`);
    for (const name of await sys.readdir(dirRel ? posix.join(root, dirRel) : root)) {
      const rel = dirRel ? `${dirRel}/${name}` : name;
      const abs = posix.join(root, rel);
      const st = await sys.stat(abs);
      if (!st) continue; // vanished while walking
      if (out.length >= limits.maxFiles) throw new WalkError(`${root} has more than ${limits.maxFiles} entries`);
      const hidden = name.startsWith(".");
      if (st.type === "dir") {
        out.push({ rel, kind: "dir", size: 0 });
        if (!hidden) await visit(rel, depth + 1); // dot folders (.git) are never published: listed for the scanner, not entered
      } else if (st.type === "file") {
        if (!hidden) bytes += st.size; // dot files are never published, so they do not count toward the size limit
        if (bytes > limits.maxBytes) throw new WalkError(`${root} is larger than ${limits.maxBytes} bytes`);
        out.push({ rel, kind: "file", size: st.size });
      } else if (st.type === "symlink") {
        out.push({ rel, kind: "symlink", size: st.size, target: await sys.readlink(abs) });
      } else {
        throw new WalkError(`${abs} is not a regular file, folder or symlink`);
      }
    }
  };
  await visit("", 1);
  return out;
}

/** Why a link was refused, for the publish error and the scanner. */
export const SYMLINK_RULE = "links may not contain .. or start with /; copy the file instead";

/**
 * True when a symlink's link text is relative and has no ".." segment. Resolution can then only
 * move downward from the link's own folder, so it always stays inside the site, however links
 * are chained. (A lexical check is not enough: a/b/m -> ../.. then x -> a/b/m/../../etc/passwd
 * looks inside, but the kernel follows m first and lands outside.)
 */
export function symlinkTargetAllowed(target: string): boolean {
  return target !== "" && !target.startsWith("/") && !target.split("/").includes("..");
}
