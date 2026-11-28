import { confirm, UsageError, type Command } from "../cli";
import { requireRoot } from "../context";
import { loadState } from "../state";
import { SETUP_RERUN_HINT, staleSettings } from "../system/systemd";
import { runUpdate } from "../update";

export const updateCommand: Command = async (ctx, args) => {
  requireRoot(ctx);
  if (args.args.length > 0) throw new UsageError("usage: anyone-host update [--yes]");
  const arch = ctx.arch === "x64" ? "amd64" : ctx.arch === "arm64" ? "arm64" : null;
  if (!arch) throw new UsageError(`unsupported architecture: ${ctx.arch}`);
  // A release that changed the watchdog unit or the nginx site needs setup re-run; an earlier update may have left that undone.
  const port = (await loadState(ctx.sys).catch(() => null))?.port ?? null;
  const stale = await staleSettings(ctx.sys, port);
  if (stale.length > 0) ctx.io.out(`${SETUP_RERUN_HINT} ${stale.join(", ")}`);
  const result = await runUpdate({
    sys: ctx.sys,
    net: ctx.net,
    arch,
    confirm: (q) => confirm(ctx.io, q, { yes: args.yes }),
    out: (l) => ctx.io.out(l),
  });
  if (result === "updated") {
    ctx.io.out('If the new version writes its settings differently, "sudo anyone-host status" says so and tells you to run setup again.');
  }
  return result === "cancelled" ? 1 : 0;
};
