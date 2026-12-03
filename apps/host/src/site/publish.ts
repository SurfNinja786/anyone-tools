import { sanitizeLogLine } from "@anyone-tools/common";
import { posix } from "node:path";
import { withHostLock } from "../locks";
import { PATHS, PUBLISH_LOCK } from "../paths";
import type { Sys } from "../sys";
import { asSourceChanged, dotAncestor, SourceChangedError, SYMLINK_RULE, symlinkTargetAllowed, walkSource, type SourceTree, type WalkLimits } from "./walk";

export const KEEP_RELEASES = 3;
const HS_SECRET_KEY_NAME = "hs_ed25519_secret_key";
/** A UTC timestamp, plus a zero-padded counter for a second publish in the same second, so names sort by age. */
const RELEASE_ID = /^\d{8}T\d{6}Z(?:-\d{3})?$/;

/** After the file name, when copyFileNoFollow's `owner` check refuses a file (troubleshooting.md quotes it). */
export const HARD_LINK_TEXT = "is a hard link to a file owned by another user, or is not readable by everyone; anyone-host will not publish it";

export class PublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishError";
  }
}

export interface PublishResult {
  id: string;
  files: number;
  bytes: number;
  hasIndex: boolean;
  pruned: string[];
}

/** The UTC second a release id names (its suffix ignored). */
function releaseTime(id: string): number {
  const d = (from: number, len: number) => Number(id.slice(from, from + len));
  return Date.UTC(d(0, 4), d(4, 2) - 1, d(6, 2), d(9, 2), d(11, 2), d(13, 2));
}

export function releaseId(now: number): string {
  return `${new Date(now).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

/**
 * Copies the source folder into releases/<id> (files 0644, folders 0755, readable by nginx's
 * www-data), then swaps the `current` symlink atomically: a temp link renamed over it. Keeps the
 * newest KEEP_RELEASES releases. Refuses every symlink whose target is absolute or has a ".." segment (symlinkTargetAllowed).
 *
 * Pass `tree` (from walkSource) when the caller already walked and scanned the folder, so what is
 * published is exactly what was scanned; `src` is then unused. Every file is copied from the
 * resolved root with copyFileNoFollow(…, { within: root }): a file or parent folder swapped for a
 * symlink after the walk, or a file whose size changed, is a SourceChangedError, and nothing is
 * published. `owner` is the resolved root's uid: a file someone else owns that has a second hard
 * link, or that not everyone may read, is a PublishError (a hard link to /etc/shadow, say, made
 * after the scan on a host with fs.protected_hardlinks=0). Dot files and folders are skipped. The copy, the swap and the pruning run under PUBLISH_LOCK.
 */
export async function publishSite(
  sys: Sys,
  src: string,
  opts: { now: number; tree?: SourceTree; limits?: WalkLimits; webRoot?: string; lockTimeoutMs?: number },
): Promise<PublishResult> {
  const webRoot = opts.webRoot ?? PATHS.webRoot;
  const releases = posix.join(webRoot, "releases");
  const current = posix.join(webRoot, "current");
  const tree = opts.tree ?? (await walkSource(sys, src, opts.limits));
  const root = tree.root;
  // Dot files and folders (.env, .git) are never copied into the world-readable release.
  const entries = tree.entries.filter((e) => dotAncestor(e.rel) === null);

  // Defence in depth: the scanner refuses key files too, but a key must never reach a world-readable release.
  const keys = entries.filter((e) => posix.basename(e.rel) === HS_SECRET_KEY_NAME);
  if (keys.length > 0) {
    throw new PublishError(`refusing to publish a hidden-service key: ${keys.map((e) => sanitizeLogLine(e.rel)).join(", ")}`);
  }

  const escaping = entries.filter((e) => e.kind === "symlink" && !symlinkTargetAllowed(e.target ?? ""));
  if (escaping.length > 0) {
    const list = escaping.map((e) => `${sanitizeLogLine(e.rel)} -> ${sanitizeLogLine(e.target ?? "")}`).join(", ");
    throw new PublishError(`refusing to publish: ${SYMLINK_RULE}: ${list}`);
  }

  // Files are copied only if this user owns them, or if they have one link and everyone may read them.
  const rootInfo = await sys.stat(root);
  if (rootInfo?.type !== "dir") throw new SourceChangedError(".", "ENOTDIR");
  const owner = rootInfo.uid;

  return withHostLock(
    sys,
    PUBLISH_LOCK,
    async () => {
      const currentInfo = await sys.stat(current);
      if (currentInfo && currentInfo.type !== "symlink") {
        throw new PublishError(`${current} is a real folder, not a link; move it away first`);
      }

      await sys.mkdir(webRoot, 0o755);
      await sys.mkdir(releases, 0o755);
      // Leftovers from an interrupted run: staging folders and temp links for the swap.
      for (const name of await sys.readdir(releases)) {
        if (name.startsWith(".staging-")) await sys.rm(posix.join(releases, name), { recursive: true });
      }
      for (const name of await sys.readdir(webRoot)) {
        if (name.startsWith(".current-") && name.endsWith(".tmp")) await sys.rm(posix.join(webRoot, name));
      }

      // Above every release from the same second, never a freed (pruned) lower name, so ids keep sorting by age.
      // Never before the newest release, even if the clock went back: a release that sorts below
      // older ones would point `current` at the newest yet be the next one pruned.
      const names = await sys.readdir(releases);
      const newest = names.filter((n) => RELEASE_ID.test(n)).sort().at(-1);
      const base = releaseId(newest ? Math.max(opts.now, releaseTime(newest)) : opts.now);
      let last = -1;
      for (const name of names) {
        if (name === base) last = Math.max(last, 0);
        else if (name.startsWith(`${base}-`) && RELEASE_ID.test(name)) last = Math.max(last, Number(name.slice(base.length + 1)));
      }
      if (last >= 999) throw new PublishError("too many releases in the same second");
      const id = last < 0 ? base : `${base}-${String(last + 1).padStart(3, "0")}`;
      if (await sys.exists(posix.join(releases, id))) throw new PublishError(`${posix.join(releases, id)} already exists`);

      const staging = posix.join(releases, `.staging-${id}`);
      let files = 0;
      let bytes = 0;
      try {
        await sys.mkdir(staging, 0o755);
        for (const e of entries) {
          const to = posix.join(staging, e.rel);
          if (e.kind === "dir") await sys.mkdir(to, 0o755);
          else if (e.kind === "symlink") await sys.symlink(e.target!, to);
          else {
            let n: number;
            try {
              n = await sys.copyFileNoFollow(posix.join(root, e.rel), to, 0o644, { within: root, maxBytes: e.size, owner });
            } catch (err) {
              if ((err as { code?: unknown } | null)?.code === "EPERM") {
                throw new PublishError(`${sanitizeLogLine(e.rel)} ${HARD_LINK_TEXT}`);
              }
              throw asSourceChanged(err, e.rel);
            }
            if (n !== e.size) throw new SourceChangedError(e.rel, "ECHANGED"); // it shrank
            files++;
            bytes += n;
          }
        }
        await sys.rename(staging, posix.join(releases, id));
      } catch (e) {
        await sys.rm(staging, { recursive: true }).catch(() => {});
        throw e;
      }
      await sys.fsyncDir(releases);

      const tmpLink = posix.join(webRoot, `.current-${id}.tmp`);
      await sys.rm(tmpLink);
      await sys.symlink(`releases/${id}`, tmpLink);
      await sys.rename(tmpLink, current);
      await sys.fsyncDir(webRoot);

      const all = (await sys.readdir(releases)).filter((n) => RELEASE_ID.test(n)).sort().reverse();
      const pruned: string[] = [];
      for (const old of all.slice(KEEP_RELEASES)) {
        if (old === id) continue;
        await sys.rm(posix.join(releases, old), { recursive: true });
        pruned.push(old);
      }

      const hasIndex = entries.some((e) => e.rel === "index.html" && e.kind !== "dir");
      return { id, files, bytes, hasIndex, pruned };
    },
    { timeoutMs: opts.lockTimeoutMs },
  );
}
