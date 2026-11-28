import { posix } from "node:path";
import type { Sys } from "./sys";

/**
 * Warnings for a folder anyone-host (as root) is about to read from, such as a site to publish:
 * the folder or any folder above it can be changed by other users (group or world write, except a
 * sticky folder like /tmp), or is owned by someone not in `trustedUids` (root and SUDO_UID). Such
 * a user could swap files while root reads them. Pass a path from `sys.realpath`.
 */
export async function sourceTrustWarnings(sys: Sys, realPath: string, trustedUids: readonly number[]): Promise<string[]> {
  const out: string[] = [];
  for (let cur = posix.resolve(realPath); ; cur = posix.dirname(cur)) {
    const s = await sys.stat(cur);
    if (s && s.type !== "symlink") {
      const sticky = s.type === "dir" && (s.mode & 0o1000) !== 0;
      if ((s.mode & 0o022) !== 0 && !sticky) out.push(`${cur} can be changed by other users (mode ${(s.mode & 0o777).toString(8)})`);
      if (!trustedUids.includes(s.uid)) out.push(`${cur} is owned by uid ${s.uid}`);
    }
    if (cur === "/") return out;
  }
}
