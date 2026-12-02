import type { Command } from "../cli";
import { requireRoot } from "../context";
import { checkName } from "../name/uns";
import { loadState } from "../state";
import { REFRESH_SETTLE_MS } from "../system/anon-control";
import { ANON_UNIT, isActive, SETUP_RERUN_HINT, staleSettings, unitLastExit, WATCHDOG_SERVICE, WATCHDOG_TIMER } from "../system/systemd";

/** The timer runs every 10 minutes, so a result older than this means runs are missing. */
const STALE_CHECK_MS = 30 * 60_000;

function formatAge(ms: number): string {
  if (ms < 0) return "in the future: the clock changed";
  if (ms < 60_000) return "just now";
  if (ms < 60 * 60_000) return `${Math.floor(ms / 60_000)} min ago`;
  if (ms < 48 * 3_600_000) return `${Math.floor(ms / 3_600_000)} h ago`;
  return `${Math.floor(ms / 86_400_000)} days ago`;
}

/** systemd's exit status when it cannot set up a unit's sandbox (mount namespace). */
const EXIT_NAMESPACE = 226;

export const statusCommand: Command = async (ctx) => {
  requireRoot(ctx);
  const state = await loadState(ctx.sys);
  if (!state.address) {
    ctx.io.out("Not set up yet. Run: sudo anyone-host setup");
    return 1;
  }
  ctx.io.out("Checking through the Anyone network (this can take a minute)…");
  let probe = await ctx.anyone.probe(state.address);
  let refreshed = false;
  if (!probe.up) {
    // anon may hold a stale copy of the site's descriptor (E2E run 2): ask it to fetch a new one, then look again.
    const r = await ctx.anyone.refreshDescriptor(state.address);
    if (r.ok) {
      await ctx.sleep(REFRESH_SETTLE_MS);
      probe = await ctx.anyone.probe(state.address);
      refreshed = probe.up;
    }
  }
  let site = `up (${probe.detail}, checked through the Anyone network${refreshed ? ", after refreshing its descriptor" : ""})`;
  if (!probe.up) {
    // Tell "the site is down" apart from "this server cannot reach the network to check".
    const net = await ctx.anyone.networkCheck();
    site =
      net.state === "network"
        ? `could not check (the Anyone network is not reachable from this server: ${net.detail})`
        : net.state === "local"
          ? `DOWN (anon@default is not running properly: ${net.detail})`
          : `DOWN (${probe.detail}, checked through the Anyone network)`;
  }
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
  let last = "has not run yet";
  if (state.lastCheck) {
    const age = ctx.sys.now() - state.lastCheck.at;
    last = `${new Date(state.lastCheck.at).toISOString()} (${formatAge(age)}): ${state.lastCheck.outcome} (${state.lastCheck.detail})`;
    if (age > STALE_CHECK_MS) last += ". Warning: this is more than 30 minutes old; is the watchdog timer running?";
  }

  ctx.io.out(`Site:      ${site}`);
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
  const stale = await staleSettings(ctx.sys, state.port);
  if (stale.length > 0) ctx.io.out(`\n${SETUP_RERUN_HINT} ${stale.join(", ")}`);
  return probe.up ? 0 : 1;
};
