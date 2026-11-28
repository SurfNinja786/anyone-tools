import type { Command } from "../cli";
import { requireRoot } from "../context";
import { checkName } from "../name/uns";
import { loadState } from "../state";
import { ANON_UNIT, isActive, unitLastExit, WATCHDOG_SERVICE, WATCHDOG_TIMER } from "../system/systemd";

/** systemd's exit status when it cannot set up a unit's sandbox (mount namespace). */
const EXIT_NAMESPACE = 226;

export const statusCommand: Command = async (ctx) => {
  requireRoot(ctx);
  const state = await loadState(ctx.sys);
  if (!state.address) {
    ctx.io.out("Not set up yet. Run: sudo anyone-host setup");
    return 1;
  }
  const probe = await ctx.anyone.probe(state.address);
  const anon = await isActive(ctx.sys, ANON_UNIT);
  const nginx = await isActive(ctx.sys, "nginx");
  const timer = await isActive(ctx.sys, WATCHDOG_TIMER);
  const lastExit = await unitLastExit(ctx.sys, WATCHDOG_SERVICE);

  let name = 'none yet (see "sudo anyone-host name")';
  if (state.name) {
    try {
      const c = checkName(await ctx.anyone.fetchList(), state.name, state.address);
      name =
        c.state === "live"
          ? `${state.name} (live)`
          : c.state === "absent"
            ? `${state.name} (not on the hosts list yet)`
            : c.state === "other-address"
              ? `${state.name} (points to a different address: ${c.address})`
              : `${state.name} (${c.message})`;
    } catch (e) {
      name = `${state.name} (could not fetch the hosts list: ${e instanceof Error ? e.message : String(e)})`;
    }
  }
  const last = state.lastCheck
    ? `${new Date(state.lastCheck.at).toISOString()}: ${state.lastCheck.outcome} (${state.lastCheck.detail})`
    : "has not run yet";

  ctx.io.out(`Site:      ${probe.up ? "up" : "DOWN"} (${probe.detail}, checked through the Anyone network)`);
  ctx.io.out(`Address:   http://${state.address}`);
  ctx.io.out(`Name:      ${name}`);
  ctx.io.out(`Watchdog:  ${last}`);
  if (lastExit && lastExit.result !== "success" && lastExit.status === EXIT_NAMESPACE) {
    ctx.io.out(
      `           Its last run could not start (226/NAMESPACE): systemd could not set up the watchdog's sandbox. ` +
        `This happens on some container-based servers (LXC, OpenVZ), so the site is not being watched. ` +
        `Details: journalctl -u ${WATCHDOG_SERVICE}`,
    );
  }
  ctx.io.out(`Services:  anon@default ${anon}, nginx ${nginx}, watchdog timer ${timer}`);
  ctx.io.out(`Alerts:    ${state.alerts.enabled ? `on (${state.alerts.server})` : "off"}`);
  return probe.up ? 0 : 1;
};
