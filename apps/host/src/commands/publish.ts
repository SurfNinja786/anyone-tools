import { sanitizeLogLine } from "@anyone-tools/common";
import { posix } from "node:path";
import { UsageError, type Command } from "../cli";
import { requireRoot, type Ctx } from "../context";
import { publishSite } from "../site/publish";
import { blockingFindings, formatFindings, scanSite, type FindingKind } from "../site/scan";
import { walkSource } from "../site/walk";
import { loadState } from "../state";
import { sourceTrustWarnings } from "../trust";

/** Findings that --force cannot override. */
const REFUSED_KINDS: ReadonlySet<FindingKind> = new Set(["symlink-outside", "secret-key"]);

/**
 * Walks `dir` once, scans that tree, prints the findings, and publishes the same tree unless a
 * finding blocks it. Warnings ("!") need `force`; a link that leaves the folder (publishSite
 * refuses it too) or a hidden-service key is refused even with `force`. Returns true when
 * published. A file changed after the walk throws SourceChangedError (runCli prints its message).
 */
export async function scanAndPublish(ctx: Ctx, dir: string, force: boolean): Promise<boolean> {
  const tree = await walkSource(ctx.sys, dir);
  const findings = await scanSite(ctx.sys, tree.root, { tree });
  const trusted = ctx.sudoUid === null ? [0] : [0, ctx.sudoUid];
  const trust = await sourceTrustWarnings(ctx.sys, tree.root, trusted);
  if (findings.length > 0 || trust.length > 0) {
    ctx.io.out(`Checked ${dir}:`);
    if (findings.length > 0) ctx.io.out(formatFindings(findings));
    for (const w of trust) ctx.io.out(`  i ${sanitizeLogLine(w)} (another user could swap files while anyone-host copies them)`);
  }
  const refused = findings.filter((f) => REFUSED_KINDS.has(f.kind));
  if (refused.length > 0) {
    ctx.io.err(
      `Not published: ${refused.length} finding(s) above can never be published (links that leave the folder, or hidden-service keys). ` +
        "--force cannot override this; remove them from the folder (copy linked files in instead).",
    );
    return false;
  }
  const blocking = blockingFindings(findings);
  if (blocking.length > 0 && !force) {
    ctx.io.err(`Not published: ${blocking.length} warning(s) above (marked "!"). Fix them, or run again with --force to publish anyway.`);
    return false;
  }
  const r = await publishSite(ctx.sys, tree.root, { now: ctx.sys.now(), tree });
  ctx.io.out(`Published ${r.files} file(s), ${r.bytes} bytes (release ${r.id}).`);
  if (!r.hasIndex) ctx.io.out('Note: there is no index.html at the top of the folder, so your front page shows "404 Not Found".');
  return true;
}

export const publishCommand: Command = async (ctx, args) => {
  requireRoot(ctx);
  if (args.args.length !== 1) throw new UsageError("usage: anyone-host publish <folder>");
  const dir = posix.resolve(ctx.cwd, args.args[0]!);
  const state = await loadState(ctx.sys); // a plain read: a corrupt state file stops us before any copy
  const ok = await scanAndPublish(ctx, dir, args.force);
  if (ok && state.address === null) {
    ctx.io.out("Note: setup has not run yet, so nothing serves these files. Run: sudo anyone-host setup");
  }
  return ok ? 0 : 1;
};
