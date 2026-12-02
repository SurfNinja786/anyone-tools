import type { LogLevel } from "@anyone-tools/common";
import { withHostLock } from "./locks";
import { WATCHDOG_LOCK } from "./paths";
import { RESTART_BACKOFF_INITIAL_MS, RESTART_BACKOFF_MAX_MS, type AlertsConfig, type HostState, type WatchdogResult } from "./state";
import type { Sys } from "./sys";
import { REFRESH_SETTLE_MS, type RefreshResult } from "./system/anon-control";
import { ANON_UNIT } from "./system/systemd";
import { TIMEOUTS, WATCHDOG_TIMEOUT_START_MIN, WATCHDOG_WORST_CASE_MS } from "./system/timeouts";

export interface ProbeResult {
  up: boolean;
  detail: string;
}

/**
 * "ok": the Anyone network works (a hosts list verified, or a signer answered at all).
 * "network": no signer could be reached, while the local client looked healthy.
 * "local": the local client is at fault (SOCKS port refused, or anon@default not active).
 */
export type NetworkVerdict = "ok" | "network" | "local";

export interface NetworkCheck {
  state: NetworkVerdict;
  detail: string;
}

export const RECHECK_DELAY_MS = 2 * 60_000;
export const ALERT_MIN_INTERVAL_MS = 6 * 3_600_000;
/** Step 1 and the re-check: one fetch and one retry. */
export const PROBE_ATTEMPTS = 2;
/**
 * After this many "network" runs in a row (about an hour with the 10-minute timer), the next one
 * is treated as a local-client fault: a stuck anon can look exactly like a network outage.
 */
export const NETWORK_STREAK_LIMIT = 6;

export interface RestartUnit {
  unit: string;
  /** How logs and the recorded detail name it. */
  label: string;
  timeoutMs: number;
  /** Deadline of the config check run before each restart (anon --verify-config, nginx -t). */
  checkTimeoutMs: number;
}

const ANON: RestartUnit = { unit: ANON_UNIT, label: "anon", timeoutMs: TIMEOUTS.restartUnit, checkTimeoutMs: TIMEOUTS.verifyConfig };
const NGINX: RestartUnit = { unit: "nginx", label: "nginx", timeoutMs: TIMEOUTS.nginxReload, checkTimeoutMs: TIMEOUTS.nginxTest };
/** Restarted in this order when the site is down but the network is fine (in the worst-case sum). */
export const RESTART_UNITS: readonly RestartUnit[] = [ANON, NGINX];

export interface WatchdogDeps {
  /** One fetch of the site through SOCKS (60 s timeout), reading only the status line. */
  probe: () => Promise<ProbeResult>;
  /**
   * Asks the local anon to fetch the site's descriptor again (HSFETCH on its control socket,
   * 5 s deadline). A throw counts as refused.
   */
  refresh: () => Promise<RefreshResult>;
  /** Is the Anyone network reachable, and is the local client healthy? Must not throw. */
  networkCheck: () => Promise<NetworkCheck>;
  /** `systemctl restart <unit>` with this deadline. A timeout must throw (run's ExecError does). */
  restart: (unit: string, timeoutMs: number) => Promise<void>;
  /**
   * Checks the unit's config on disk before it is restarted: null when valid, else the reason. A
   * restart onto a config the program rejects would stop it (nginx for every site on the machine).
   * A check that throws counts as invalid.
   */
  checkConfig: (unit: string, timeoutMs: number) => Promise<string | null>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (level: LogLevel, msg: string) => void;
  /** Sends the down alert to `alerts` (the settings re-read by alertsNow, when given). */
  alert: (alerts: AlertsConfig) => Promise<void>;
  /**
   * Re-reads the alert settings right before alerting (a plain read, no lock), so an
   * "alerts off" made while this run waited is respected. Without it, the run's input is used.
   */
  alertsNow?: () => Promise<Pick<HostState, "alerts" | "lastAlertAt">>;
}

/** What a run reads from the state. */
export type WatchdogState = Pick<HostState, "alerts" | "lastAlertAt" | "networkStreak" | "lastRestartAt" | "restartBackoffMs">;

/** What a run hands back to be saved (with updateStateIfExists). */
export interface WatchdogRun {
  result: WatchdogResult;
  lastAlertAt: number | null;
  alerted: boolean;
  networkStreak: number;
  lastRestartAt: number | null;
  restartBackoffMs: number;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function probeOnce(deps: WatchdogDeps): Promise<ProbeResult> {
  try {
    return await deps.probe();
  } catch (e) {
    return { up: false, detail: message(e) };
  }
}

/** Step 1's rule, also used for the re-check: one fetch and one retry (PROBE_ATTEMPTS). */
async function probeWithRetry(deps: WatchdogDeps): Promise<ProbeResult> {
  let r = await probeOnce(deps);
  for (let i = 1; i < PROBE_ATTEMPTS && !r.up; i++) r = await probeOnce(deps);
  return r;
}

/**
 * Asks anon to re-fetch the descriptor (E2E run 2: anon's client can keep a stale copy whose intro
 * points are dead, and then every probe fails while the site itself is fine). True when anon
 * accepted; then this waits REFRESH_SETTLE_MS, so anon has the new copy before the next probe.
 */
async function refreshDescriptor(deps: WatchdogDeps): Promise<boolean> {
  let r: RefreshResult;
  try {
    r = await deps.refresh();
  } catch (e) {
    r = { ok: false, detail: message(e) };
  }
  deps.log("info", `descriptor refresh: ${r.detail}`);
  if (r.ok) await deps.sleep(REFRESH_SETTLE_MS);
  return r.ok;
}

/** True when `since` is in [0, window). A negative delta (the clock stepped back) never counts. */
function within(now: number, at: number | null, windowMs: number): boolean {
  if (at === null) return false;
  const d = now - at;
  return d >= 0 && d < windowMs;
}

/**
 * True once a whole backoff window has passed since the last restart (or there was none), so an
 * up result may reset the backoff. Inside the window the backoff stays: the site may be flapping.
 */
function stayedUp(now: number, state: WatchdogState): boolean {
  return !within(now, state.lastRestartAt, state.restartBackoffMs);
}

const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;

/**
 * The spec's watchdog, once:
 * 1. Fetch the site (one retry); up: record it and stop. Down: ask anon to fetch the site's
 *    descriptor again (HSFETCH); when it accepts, wait REFRESH_SETTLE_MS and fetch once more. Up
 *    then: record "up after refreshing its descriptor" and stop, with no restart.
 * 2. Down: check the network. "network" (signers unreachable, local client healthy): log it, no
 *    restart, no alert; after NETWORK_STREAK_LIMIT such runs in a row, the next one is handled as
 *    a local-client fault instead. "local" (SOCKS refused, anon@default not active): restart anon
 *    only. "ok": restart anon@default and nginx.
 * 3. Restart, unless the last restart was less than restartBackoffMs ago (30 min, doubled after
 *    each restart that did not help, at most 4 h; a restart that fixed the site keeps at least 30 min;
 *    reset only once the site has stayed up for a whole window). Wait 2 minutes after
 *    a restart, refresh the descriptor again (the restarted anon fetches it at once, possibly
 *    the stale copy), then fetch again (one retry). A skipped restart still gets the re-check. Each
 *    unit's config is checked first (anon --verify-config, nginx -t); a unit whose config is
 *    invalid is not restarted, and if none is restarted the run goes on like a skipped restart.
 *    One warning gives the cause and the decision: "restarting <units>" only for units that will
 *    be restarted, otherwise "not restarting yet" (backoff) or "not restarting" (configs invalid).
 * 4. Still down and alerts on: alert, at most once per 6 hours. The alert settings are re-read
 *    first (deps.alertsNow), so an "alerts off" made during the run is respected.
 */
export async function runWatchdog(deps: WatchdogDeps, state: WatchdogState): Promise<WatchdogRun> {
  let lastAlertAt = state.lastAlertAt;
  let alerted = false;
  let networkStreak = state.networkStreak;
  let lastRestartAt = state.lastRestartAt;
  let restartBackoffMs = state.restartBackoffMs;
  const done = (outcome: WatchdogResult["outcome"], detail: string): WatchdogRun => ({
    result: { at: deps.now(), outcome, detail: detail.slice(0, 2000) },
    lastAlertAt,
    alerted,
    networkStreak,
    lastRestartAt,
    restartBackoffMs,
  });

  const first = await probeWithRetry(deps);
  if (first.up) {
    deps.log("info", `site up: ${first.detail}`);
    networkStreak = 0;
    restartBackoffMs = stayedUp(deps.now(), state) ? 0 : state.restartBackoffMs;
    return done("up", first.detail);
  }
  if (await refreshDescriptor(deps)) {
    const again = await probeOnce(deps);
    if (again.up) {
      deps.log("info", `site up after refreshing its descriptor: ${again.detail}`);
      networkStreak = 0;
      restartBackoffMs = stayedUp(deps.now(), state) ? 0 : state.restartBackoffMs;
      return done("up", `up after refreshing its descriptor: ${again.detail}`);
    }
  }

  const network = await deps.networkCheck();
  let units: readonly RestartUnit[];
  /** Why a restart is due; the decision (restarting, or why not) is logged after it, once known. */
  let cause: string;
  if (network.state === "network") {
    networkStreak = state.networkStreak + 1;
    if (state.networkStreak < NETWORK_STREAK_LIMIT) {
      deps.log("warn", `network issue: the site is down (${first.detail}) and the hosts list is unreachable too (${network.detail}); not restarting`);
      return done("network", `site down (${first.detail}); hosts list unreachable (${network.detail})`);
    }
    cause = `the hosts list has been unreachable for ${networkStreak} runs in a row (${network.detail}); treating it as a local client fault`;
    units = [ANON];
  } else if (network.state === "local") {
    networkStreak = 0;
    cause = `site down (${first.detail}) and the local anon client is at fault (${network.detail})`;
    units = [ANON];
  } else {
    networkStreak = 0;
    cause = `site down (${first.detail}) but the network is fine`;
    units = RESTART_UNITS;
  }

  const restartAt = deps.now();
  const skip = within(restartAt, state.lastRestartAt, state.restartBackoffMs);
  const restarted: RestartUnit[] = [];
  const invalid: string[] = [];
  if (skip) {
    deps.log(
      "warn",
      `${cause}; not restarting yet: the last restart was ${minutes(restartAt - state.lastRestartAt!)} ago (wait is now ${minutes(state.restartBackoffMs)})`,
    );
  } else {
    // Every config is checked before any restart, so the decision line names exactly what restarts.
    const valid: RestartUnit[] = [];
    for (const u of units) {
      let problem: string | null;
      try {
        problem = await deps.checkConfig(u.unit, u.checkTimeoutMs);
      } catch (e) {
        problem = message(e);
      }
      if (problem !== null) {
        deps.log("error", `config invalid, not restarting ${u.unit}: ${problem}`);
        invalid.push(u.label);
      } else {
        valid.push(u);
      }
    }
    if (valid.length === 0) {
      deps.log("warn", `${cause}; not restarting: the config of ${invalid.join(" and ")} is invalid`);
    } else {
      deps.log("warn", `${cause}; restarting ${describeUnits(valid)}`);
    }
    for (const u of valid) {
      restarted.push(u); // counted even when the restart fails: it may have stopped the unit
      try {
        await deps.restart(u.unit, u.timeoutMs);
      } catch (e) {
        // A systemctl timeout arrives as ExecError "… timed out after N ms", so it is logged as such.
        deps.log("error", `restarting ${u.unit} failed: ${message(e)}`);
      }
    }
    if (restarted.length > 0) {
      lastRestartAt = restartAt;
      await deps.sleep(RECHECK_DELAY_MS);
      await refreshDescriptor(deps);
    }
  }
  /** Nothing was restarted (backoff, or every config invalid): handled like a skipped restart. */
  const noRestart = restarted.length === 0;
  const invalidNote = invalid.length > 0 ? ` (config invalid: ${invalid.join(", ")}, not restarted)` : "";

  const second = await probeWithRetry(deps);
  if (second.up) {
    networkStreak = 0;
    // A restart that "fixed" the site keeps at least the initial backoff, so a site that recovers
    // after every restart and fails again by the next run is not restarted every 10 minutes.
    if (noRestart) restartBackoffMs = stayedUp(deps.now(), state) ? 0 : state.restartBackoffMs;
    else restartBackoffMs = Math.max(state.restartBackoffMs, RESTART_BACKOFF_INITIAL_MS);
    const how = noRestart ? `up again without a restart${invalidNote}` : `up after restarting ${describeUnits(restarted)}${invalidNote}`;
    deps.log("info", `site recovered: ${how}: ${second.detail}`);
    return done("recovered", `${how}: ${second.detail}`);
  }
  if (!noRestart) restartBackoffMs = state.restartBackoffMs === 0 ? RESTART_BACKOFF_INITIAL_MS : Math.min(2 * state.restartBackoffMs, RESTART_BACKOFF_MAX_MS);

  const detail = skip
    ? `still down (restart skipped, backoff): ${second.detail}`
    : noRestart
      ? `still down${invalidNote}: ${second.detail}`
      : `still down after restarting ${describeUnits(restarted)}${invalidNote}: ${second.detail}`;
  deps.log("error", `site ${detail}`);
  let current: Pick<HostState, "alerts" | "lastAlertAt"> = state;
  if (deps.alertsNow) {
    try {
      current = await deps.alertsNow();
    } catch (e) {
      deps.log("warn", `could not re-read the alert settings (${message(e)}); not alerting`);
      return done("down", detail);
    }
    lastAlertAt = current.lastAlertAt;
  }
  if (!current.alerts.enabled) return done("down", detail);
  const now = deps.now();
  if (within(now, current.lastAlertAt, ALERT_MIN_INTERVAL_MS)) {
    deps.log("info", `alert already sent at ${new Date(current.lastAlertAt!).toISOString()}; at most one every 6 hours`);
    return done("down", detail);
  }
  try {
    await deps.alert(current.alerts);
    deps.log("warn", "down alert sent");
    lastAlertAt = now;
    alerted = true;
  } catch (e) {
    deps.log("warn", `ntfy unreachable (${message(e)}); will retry on the next run`);
  }
  return done("down", detail);
}

function describeUnits(units: readonly RestartUnit[]): string {
  return units.map((u) => u.label).join(" and ");
}

/**
 * Runs `fn` holding WATCHDOG_LOCK, so two watchdog runs never overlap (a manual run and the timer,
 * or a run that outlived TimeoutStartSec's kill). The lock is tried once: when another run holds
 * it, this logs "another watchdog run is in progress" and returns null; the caller exits 0.
 */
export async function withWatchdogLock<T>(sys: Sys, log: (level: LogLevel, msg: string) => void, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await withHostLock(sys, WATCHDOG_LOCK, fn, { timeoutMs: 0 });
  } catch (e) {
    const err = e as { code?: unknown; path?: unknown };
    if (err?.code === "EBUSY" && err.path === WATCHDOG_LOCK) {
      log("info", "another watchdog run is in progress");
      return null;
    }
    throw e;
  }
}

/**
 * What setup and uninstall print while they wait for a watchdog run in progress: the run's worst
 * case, rounded up to whole minutes (17 min for 1018 s).
 */
export const WATCHDOG_WAIT_NOTE = `Waiting for a watchdog check in progress to finish (up to ${Math.ceil(WATCHDOG_WORST_CASE_MS / 60_000)} minutes)...`;

/** Longer than any watchdog run can last: the unit's TimeoutStartSec, plus a minute for the kill. */
export const WATCHDOG_LOCK_WAIT_MS = (WATCHDOG_TIMEOUT_START_MIN + 1) * 60_000;

/**
 * For setup and uninstall: runs `fn` holding WATCHDOG_LOCK, so no watchdog run restarts anon or
 * nginx, or writes the state, while they change them. When a run is in progress, `onWait` is
 * called once and this waits for it (at most WATCHDOG_LOCK_WAIT_MS, then EBUSY).
 */
export async function holdWatchdogLock<T>(sys: Sys, onWait: () => void, fn: () => Promise<T>): Promise<T> {
  let started = false;
  try {
    return await withHostLock(sys, WATCHDOG_LOCK, () => ((started = true), fn()), { timeoutMs: 0 });
  } catch (e) {
    const err = e as { code?: unknown; path?: unknown };
    if (started || err?.code !== "EBUSY" || err.path !== WATCHDOG_LOCK) throw e;
  }
  onWait();
  return withHostLock(sys, WATCHDOG_LOCK, fn, { timeoutMs: WATCHDOG_LOCK_WAIT_MS });
}
