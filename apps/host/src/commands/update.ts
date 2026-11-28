import { confirm, UsageError, type Command } from "../cli";
import { requireRoot } from "../context";
import { runUpdate } from "../update";

export const updateCommand: Command = async (ctx, args) => {
  requireRoot(ctx);
  if (args.args.length > 0) throw new UsageError("usage: anyone-host update [--yes]");
  const arch = ctx.arch === "x64" ? "amd64" : ctx.arch === "arm64" ? "arm64" : null;
  if (!arch) throw new UsageError(`unsupported architecture: ${ctx.arch}`);
  const result = await runUpdate({
    sys: ctx.sys,
    net: ctx.net,
    arch,
    confirm: (q) => confirm(ctx.io, q, { yes: args.yes }),
    out: (l) => ctx.io.out(l),
  });
  return result === "cancelled" ? 1 : 0;
};
