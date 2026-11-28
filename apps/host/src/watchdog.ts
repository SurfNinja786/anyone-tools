import type { LogLevel } from "@anyone-tools/common";
import type { AlertsConfig, WatchdogResult } from "./state";
import { ANON_UNIT } from "./system/systemd";
import { TIMEOUTS } from "./system/timeouts";

export interface ProbeResult {
  up: boolean;
  detail: string;
}

export interface NetworkCheck {
  ok: boolean;
  detail: string;
}

export const RECHECK_DELAY_MS = 2 * 60_000;
export const ALERT_MIN_INTERVAL_MS = 6 * 3_600_000;
/** Step 1 and the re-check: one fetch and one retry. */
export const PROBE_ATTEMPTS = 2;
/** Restarted in this order in step 3, each with its own systemctl deadline (in the worst-case sum). */
export const RESTART_UNITS: readonly { unit: string; timeoutMs: number }[] = [
  { unit: ANON_UNIT, timeoutMs: TIMEOUTS.restartUnit },
  { unit: "nginx", timeoutMs: TIMEOUTS.nginxReload },
];

export interface WatchdogDeps {
  /** One fetch of the site through SOCKS (60 s timeout), reading only the status line. */
  probe: () => Promise<ProbeResult>;
  /** Can this machine fetch the Anyone hosts list? */
  networkCheck: () => Promise<NetworkCheck>;
  /** `systemctl restart <unit>` with this deadline. A timeout must throw (run's ExecError does). */
  restart: (unit: string, timeoutMs: number) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (level: LogLevel, msg: string) => void;
  alert: () => Promise<void>;
}

export interface WatchdogRun {
  result: WatchdogResult;
  lastAlertAt: number | null;
  alerted: boolean;
}

async function probeOnce(deps: WatchdogDeps): Promise<ProbeResult> {
  try {
    return await deps.probe();
  } catch (e) {
    return { up: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/** Step 1's rule, also used after the restart: one fetch and one retry (PROBE_ATTEMPTS). */
async function probeWithRetry(deps: WatchdogDeps): Promise<ProbeResult> {
  let r = await probeOnce(deps);
  for (let i = 1; i < PROBE_ATTEMPTS && !r.up; i++) r = await probeOnce(deps);
  return r;
}

/**
 * The spec's watchdog, once:
 * 1. fetch the site (one retry); up → record and stop.
 * 2. down → fetch the hosts list; that fails too → "network issue", no restart, no alert.
 * 3. restart anon@default and nginx, wait 2 minutes, fetch again (one retry).
 * 4. still down and alerts on → alert, at most once per 6 hours.
 */
export async function runWatchdog(deps: WatchdogDeps, state: { alerts: AlertsConfig; lastAlertAt: number | null }): Promise<WatchdogRun> {
  const done = (outcome: WatchdogResult["outcome"], detail: string, lastAlertAt = state.lastAlertAt, alerted = false): WatchdogRun => ({
    result: { at: deps.now(), outcome, detail: detail.slice(0, 2000) },
    lastAlertAt,
    alerted,
  });

  const first = await probeWithRetry(deps);
  if (first.up) {
    deps.log("info", `site up: ${first.detail}`);
    return done("up", first.detail);
  }

  const network = await deps.networkCheck();
  if (!network.ok) {
    deps.log("warn", `network issue: the site is down (${first.detail}) and the hosts list is unreachable too (${network.detail}); not restarting`);
    return done("network", `site down (${first.detail}); hosts list unreachable (${network.detail})`);
  }

  deps.log("warn", `site down (${first.detail}) but the network is fine; restarting ${RESTART_UNITS.map((u) => u.unit).join(" and ")}`);
  for (const { unit, timeoutMs } of RESTART_UNITS) {
    try {
      await deps.restart(unit, timeoutMs);
    } catch (e) {
      // A systemctl timeout arrives as ExecError "… timed out after N ms", so it is logged as such.
      deps.log("error", `restarting ${unit} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await deps.sleep(RECHECK_DELAY_MS);

  const second = await probeWithRetry(deps);
  if (second.up) {
    deps.log("info", `site recovered after the restart: ${second.detail}`);
    return done("recovered", `up after restarting anon and nginx: ${second.detail}`);
  }

  const detail = `still down after restarting anon and nginx: ${second.detail}`;
  deps.log("error", `site ${detail}`);
  if (!state.alerts.enabled) return done("down", detail);
  const now = deps.now();
  if (state.lastAlertAt !== null && now - state.lastAlertAt < ALERT_MIN_INTERVAL_MS) {
    deps.log("info", `alert already sent at ${new Date(state.lastAlertAt).toISOString()}; at most one every 6 hours`);
    return done("down", detail);
  }
  try {
    await deps.alert();
    deps.log("warn", "down alert sent");
    return done("down", detail, now, true);
  } catch (e) {
    deps.log("warn", `ntfy unreachable (${e instanceof Error ? e.message : String(e)}); will retry on the next run`);
    return done("down", detail);
  }
}
