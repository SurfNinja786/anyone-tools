import { UsageError, type Command } from "../cli";
import { requireRoot } from "../context";
import { normalizeName, unsInstructions, waitForName } from "../name/uns";
import { loadState, updateState } from "../state";

export const nameCommand: Command = async (ctx, args) => {
  requireRoot(ctx);
  if (args.args.length !== 1) throw new UsageError("usage: anyone-host name <name.anyone>");
  const name = normalizeName(args.args[0]!);
  const { address } = await loadState(ctx.sys);
  if (!address) {
    ctx.io.err('Your site has no address yet. Run "sudo anyone-host setup" first.');
    return 1;
  }
  ctx.io.out(unsInstructions(address, name));
  await updateState(ctx.sys, (s) => ({ ...s, name })); // STATE_LOCK only around this save, never across the wait
  ctx.io.out("");
  ctx.io.out(`Watching the Anyone hosts list for ${name}: every 2 minutes, for up to 30. Ctrl+C stops watching; "sudo anyone-host status" checks later.`);
  const result = await waitForName(
    { fetchList: () => ctx.anyone.fetchList(), sleep: ctx.sleep, now: ctx.monotonicNow, report: (l) => ctx.io.out(l) },
    name,
    address,
  );
  if (result.state === "live") {
    ctx.io.out(`✓ ${name} is live`);
    return 0;
  }
  if (result.state === "other-address") {
    ctx.io.err(`${name} points to another site. Change the record value to ${address}.`);
    return 1;
  }
  ctx.io.out(`${name} is not on the list yet. The indexer can be slow; check later with "sudo anyone-host status".`);
  return 1;
};
