import { describe, expect, test } from "bun:test";
import type { LogLevel } from "@anyone-tools/common";
import { STATE_LOCK, WATCHDOG_LOCK } from "../src/paths";
import { RESTART_BACKOFF_INITIAL_MS, RESTART_BACKOFF_MAX_MS, type AlertsConfig } from "../src/state";
import { ExecError } from "../src/sys";
import { TIMEOUTS, WATCHDOG_TIMEOUT_START_MIN } from "../src/system/timeouts";
import {
  ALERT_MIN_INTERVAL_MS,
  NETWORK_STREAK_LIMIT,
  PROBE_ATTEMPTS,
  RECHECK_DELAY_MS,
  RESTART_UNITS,
  runWatchdog,
  WATCHDOG_LOCK_WAIT_MS,
  withWatchdogLock,
  type NetworkVerdict,
  type ProbeResult,
  type WatchdogDeps,
  type WatchdogState,
} from "../src/watchdog";
import { makeAnyoneNet } from "../src/wire";
import { REFRESH_SETTLE_MS } from "../src/system/anon-control";
import { FakeSys } from "./helpers/fake-sys";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const HOUR = 3_600_000;
const MIN = 60_000;
const ON: AlertsConfig = { enabled: true, server: "https://ntfy.sh", topic: "abcdefghijklmnopqrstuvwx" };
const OFF: AlertsConfig = { ...ON, enabled: false };

function st(over: Partial<WatchdogState> = {}): WatchdogState {
  return { alerts: ON, lastAlertAt: null, networkStreak: 0, lastRestartAt: null, restartBackoffMs: 0, ...over };
}

function world(opts: {
  probes: boolean[];
  /** The clock at the start of the run. Default NOW. */
  at?: number;
  network?: NetworkVerdict;
  alertFails?: boolean;
  restartFails?: boolean;
  restartTimesOut?: boolean;
  /** Units whose config check fails, with the reason. */
  badConfig?: Record<string, string>;
  /**
   * Each descriptor refresh's answer, in order (true: anon accepted HSFETCH), recorded as
   * "refresh:ok" or "refresh:fail" events. Without it, every refresh is "not available" (no
   * control socket) and is not recorded, so the steps above are unchanged.
   */
  refreshes?: boolean[];
}) {
  const probes = [...opts.probes];
  const events: string[] = [];
  const logs: { level: LogLevel; msg: string }[] = [];
  const restartTimeouts: number[] = [];
  const checks: { unit: string; timeoutMs: number }[] = [];
  let t = opts.at ?? NOW;
  const deps: WatchdogDeps = {
    probe: async (): Promise<ProbeResult> => {
      const up = probes.shift() ?? false;
      events.push(`probe:${up ? "up" : "down"}`);
      return { up, detail: up ? "HTTP 200 in 500 ms" : "timeout after 60000ms" };
    },
    networkCheck: async () => {
      events.push("network");
      const state = opts.network ?? "ok";
      return { state, detail: state === "network" ? "every signer unreachable" : state === "local" ? "anon@default is failed" : "hosts list from signer" };
    },
    restart: async (unit, timeoutMs) => {
      events.push(`restart:${unit}`);
      restartTimeouts.push(timeoutMs);
      if (opts.restartFails && unit === "nginx") throw new Error("Job for nginx.service failed");
      if (opts.restartTimesOut && unit === "anon@default") {
        throw new ExecError("systemctl restart anon@default", 124, "", true, timeoutMs);
      }
    },
    checkConfig: async (unit, timeoutMs) => {
      checks.push({ unit, timeoutMs });
      return opts.badConfig?.[unit] ?? null;
    },
    refresh: async () => {
      if (!opts.refreshes) return { ok: false, detail: "not available: /run/anon/control (ENOENT)" };
      const ok = opts.refreshes.shift() ?? false;
      events.push(`refresh:${ok ? "ok" : "fail"}`);
      return ok ? { ok, detail: "asked anon to fetch the site's descriptor again" } : { ok, detail: "anon refused HSFETCH: 552 bad" };
    },
    sleep: async (ms) => {
      events.push(`sleep:${ms}`);
      t += ms;
    },
    now: () => t,
    log: (level, msg) => logs.push({ level, msg }),
    alert: async () => {
      events.push("alert");
      if (opts.alertFails) throw new Error("connect ETIMEDOUT");
    },
  };
  return { deps, events, logs, restartTimeouts, checks };
}

const DOWN4 = [false, false, false, false];
const SETTLE = `sleep:${REFRESH_SETTLE_MS}`;
const BOTH = ["restart:anon@default", "restart:nginx"];

describe("runWatchdog: the spec's four steps", () => {
  test("step 1: up on the first try, nothing else happens", async () => {
    const w = world({ probes: [true] });
    const r = await runWatchdog(w.deps, st());
    expect(w.events).toEqual(["probe:up"]);
    expect(r.result).toEqual({ at: NOW, outcome: "up", detail: "HTTP 200 in 500 ms" });
    expect(r.alerted).toBe(false);
  });

  test("step 1: one retry counts as up", async () => {
    const w = world({ probes: [false, true] });
    expect((await runWatchdog(w.deps, st())).result.outcome).toBe("up");
    expect(w.events).toEqual(["probe:down", "probe:up"]);
  });

  test("step 2: site down and hosts list unreachable means a network issue: no restart, no alert, streak + 1", async () => {
    const w = world({ probes: [false, false], network: "network" });
    const r = await runWatchdog(w.deps, st({ networkStreak: 2 }));
    expect(w.events).toEqual(["probe:down", "probe:down", "network"]);
    expect(r.result.outcome).toBe("network");
    expect(r.networkStreak).toBe(3);
    expect(w.logs.some((l) => l.level === "warn" && l.msg.includes("network issue"))).toBe(true);
  });

  test("step 3: restart anon@default and nginx, wait 2 minutes, recover", async () => {
    const w = world({ probes: [false, false, true] });
    const r = await runWatchdog(w.deps, st());
    expect(w.events).toEqual(["probe:down", "probe:down", "network", ...BOTH, `sleep:${RECHECK_DELAY_MS}`, "probe:up"]);
    expect(RECHECK_DELAY_MS).toBe(120_000);
    expect(r.result).toEqual({ at: NOW + RECHECK_DELAY_MS, outcome: "recovered", detail: "up after restarting anon and nginx: HTTP 200 in 500 ms" });
    expect(r).toMatchObject({ lastRestartAt: NOW, restartBackoffMs: RESTART_BACKOFF_INITIAL_MS, networkStreak: 0 });
  });

  test("a failed restart is logged and the check still runs", async () => {
    const w = world({ probes: [false, false, true], restartFails: true });
    expect((await runWatchdog(w.deps, st({ alerts: OFF }))).result.outcome).toBe("recovered");
    expect(w.logs.some((l) => l.level === "error" && l.msg.includes("Job for nginx.service failed"))).toBe(true);
  });

  test("step 4: still down with alerts off: no alert", async () => {
    const w = world({ probes: DOWN4 });
    const r = await runWatchdog(w.deps, st({ alerts: OFF }));
    expect(r.result.outcome).toBe("down");
    expect(w.events).not.toContain("alert");
    expect(r.lastAlertAt).toBeNull();
  });

  test("step 4: still down with alerts on: one alert, lastAlertAt is the check time", async () => {
    const w = world({ probes: DOWN4 });
    const r = await runWatchdog(w.deps, st());
    expect(w.events.filter((e) => e === "alert").length).toBe(1);
    expect(r.alerted).toBe(true);
    expect(r.lastAlertAt).toBe(NOW + RECHECK_DELAY_MS);
  });

  test("a probe that throws counts as down", async () => {
    const w = world({ probes: [] });
    w.deps.probe = async () => {
      throw new Error("boom");
    };
    expect((await runWatchdog(w.deps, st({ alerts: OFF }))).result.outcome).toBe("down");
  });

  test("restarts use their own deadlines: 120 s for anon@default, 90 s for nginx", async () => {
    expect(PROBE_ATTEMPTS).toBe(2);
    expect(RESTART_UNITS).toEqual([
      { unit: "anon@default", label: "anon", timeoutMs: TIMEOUTS.restartUnit, checkTimeoutMs: TIMEOUTS.verifyConfig },
      { unit: "nginx", label: "nginx", timeoutMs: TIMEOUTS.nginxReload, checkTimeoutMs: TIMEOUTS.nginxTest },
    ]);
    const w = world({ probes: [false, false, true] });
    await runWatchdog(w.deps, st({ alerts: OFF }));
    expect(w.restartTimeouts).toEqual([120_000, 90_000]);
  });

  test("a restart that times out counts as failed: logged as timed out, nginx still restarted, the result recorded", async () => {
    const w = world({ probes: DOWN4, restartTimesOut: true });
    const r = await runWatchdog(w.deps, st());
    expect(w.events).toContain("restart:nginx");
    expect(w.logs.some((l) => l.level === "error" && l.msg.includes("restarting anon@default failed") && l.msg.includes("timed out"))).toBe(true);
    expect(r.result.outcome).toBe("down");
    expect(r.alerted).toBe(true);
  });
});

describe("runWatchdog: refreshing a stale descriptor (E2E run 2)", () => {
  test("down, refresh, then up: recorded as up, no network check, no restart", async () => {
    const w = world({ probes: [false, false, true], refreshes: [true] });
    const r = await runWatchdog(w.deps, st());
    expect(w.events).toEqual(["probe:down", "probe:down", "refresh:ok", SETTLE, "probe:up"]);
    expect(REFRESH_SETTLE_MS).toBe(10_000);
    expect(r.result).toEqual({ at: NOW + REFRESH_SETTLE_MS, outcome: "up", detail: "up after refreshing its descriptor: HTTP 200 in 500 ms" });
    expect(r).toMatchObject({ lastRestartAt: null, restartBackoffMs: 0, networkStreak: 0, alerted: false });
    expect(w.logs.some((l) => l.level === "info" && l.msg.includes("up after refreshing its descriptor"))).toBe(true);
  });

  test("up after a refresh inside the backoff window keeps the backoff (the site may be flapping)", async () => {
    const w = world({ probes: [false, false, true], refreshes: [true] });
    const r = await runWatchdog(w.deps, st({ lastRestartAt: NOW - 5 * MIN, restartBackoffMs: RESTART_BACKOFF_INITIAL_MS, networkStreak: 3 }));
    expect(r).toMatchObject({ restartBackoffMs: RESTART_BACKOFF_INITIAL_MS, networkStreak: 0, lastRestartAt: NOW - 5 * MIN });
  });

  test("down, refresh, still down: on to the network check and restarts, then a refresh before the re-check", async () => {
    const w = world({ probes: [false, false, false, true], refreshes: [true, true] });
    const r = await runWatchdog(w.deps, st());
    expect(w.events).toEqual([
      "probe:down",
      "probe:down",
      "refresh:ok",
      SETTLE,
      "probe:down",
      "network",
      ...BOTH,
      `sleep:${RECHECK_DELAY_MS}`,
      "refresh:ok",
      SETTLE,
      "probe:up",
    ]);
    expect(r.result.outcome).toBe("recovered");
  });

  test("a refused refresh: no settle wait and no extra probe", async () => {
    const w = world({ probes: [false, false, true], refreshes: [false, false] });
    const r = await runWatchdog(w.deps, st());
    expect(w.events).toEqual(["probe:down", "probe:down", "refresh:fail", "network", ...BOTH, `sleep:${RECHECK_DELAY_MS}`, "refresh:fail", "probe:up"]);
    expect(r.result.outcome).toBe("recovered");
    expect(w.logs.some((l) => l.msg.includes("552 bad"))).toBe(true);
  });

  test("no refresh before the re-check when nothing was restarted (backoff)", async () => {
    const w = world({ probes: [false, false, false, false, false], refreshes: [true, true] });
    await runWatchdog(w.deps, st({ alerts: OFF, lastRestartAt: NOW - MIN, restartBackoffMs: RESTART_BACKOFF_INITIAL_MS }));
    expect(w.events.filter((e) => e.startsWith("refresh")).length).toBe(1);
  });

  test("a refresh that throws is treated as refused", async () => {
    const w = world({ probes: [false, false, true] });
    w.deps.refresh = async () => {
      throw new Error("boom");
    };
    const r = await runWatchdog(w.deps, st({ alerts: OFF }));
    expect(r.result.outcome).toBe("recovered");
    expect(w.logs.some((l) => l.msg.includes("boom"))).toBe(true);
  });
});

describe("the alert cap", () => {
  test("no second alert within 6 hours", async () => {
    expect(ALERT_MIN_INTERVAL_MS).toBe(6 * HOUR);
    const w = world({ probes: DOWN4 });
    const r = await runWatchdog(w.deps, st({ lastAlertAt: NOW - HOUR }));
    expect(w.events).not.toContain("alert");
    expect(r.lastAlertAt).toBe(NOW - HOUR);
    expect(w.logs.some((l) => l.msg.includes("alert already sent"))).toBe(true);
  });

  test("a new alert once 6 hours have passed", async () => {
    const w = world({ probes: DOWN4 });
    const r = await runWatchdog(w.deps, st({ lastAlertAt: NOW + RECHECK_DELAY_MS - 6 * HOUR }));
    expect(r.alerted).toBe(true);
  });

  test("a lastAlertAt in the future (the clock stepped back) does not block alerts", async () => {
    const w = world({ probes: DOWN4 });
    const r = await runWatchdog(w.deps, st({ lastAlertAt: NOW + 3 * HOUR }));
    expect(r.alerted).toBe(true);
    expect(r.lastAlertAt).toBe(NOW + RECHECK_DELAY_MS);
  });

  test("ntfy unreachable: logged, lastAlertAt unchanged so the next run retries", async () => {
    const w = world({ probes: DOWN4, alertFails: true });
    const r = await runWatchdog(w.deps, st());
    expect(r.alerted).toBe(false);
    expect(r.lastAlertAt).toBeNull();
    expect(w.logs.some((l) => l.level === "warn" && l.msg.includes("ntfy unreachable") && l.msg.includes("ETIMEDOUT"))).toBe(true);
  });
});

describe("local-client faults (B-I1)", () => {
  test("a local fault restarts only anon@default, re-checks, and alerts when still down", async () => {
    const w = world({ probes: DOWN4, network: "local" });
    const r = await runWatchdog(w.deps, st({ networkStreak: 3 }));
    expect(w.events).toEqual([
      "probe:down",
      "probe:down",
      "network",
      "restart:anon@default",
      `sleep:${RECHECK_DELAY_MS}`,
      "probe:down",
      "probe:down",
      "alert",
    ]);
    expect(r.result.outcome).toBe("down");
    expect(r.result.detail).toContain("still down after restarting anon");
    expect(r.networkStreak).toBe(0);
    expect(w.logs.some((l) => l.level === "warn" && l.msg.includes("local") && l.msg.includes("anon@default is failed"))).toBe(true);
  });

  function wired(local: { socks: boolean; anon: string }) {
    const w = world({ probes: DOWN4 });
    const dialed: string[] = [];
    const a = makeAnyoneNet(
      (host) => {
        dialed.push(host);
        return Promise.reject(new Error("HostUnreachable"));
      },
      { local: { socksReachable: async () => local.socks, anonState: async () => local.anon } },
    );
    w.deps.networkCheck = () => a.networkCheck();
    return { w, dialed };
  }

  test("SOCKS refused: anon is restarted (no hosts-list fetch is tried)", async () => {
    const { w, dialed } = wired({ socks: false, anon: "active" });
    const r = await runWatchdog(w.deps, st());
    expect(w.events.filter((e) => e.startsWith("restart:"))).toEqual(["restart:anon@default"]);
    expect(dialed).toEqual([]);
    expect(r.alerted).toBe(true);
  });

  test("anon@default not active: anon is restarted", async () => {
    const { w } = wired({ socks: true, anon: "failed" });
    await runWatchdog(w.deps, st());
    expect(w.events.filter((e) => e.startsWith("restart:"))).toEqual(["restart:anon@default"]);
  });

  test(`a streak of ${NETWORK_STREAK_LIMIT} network issues: the next one restarts anon and alerts`, async () => {
    expect(NETWORK_STREAK_LIMIT).toBe(6);
    const w = world({ probes: DOWN4, network: "network" });
    const r = await runWatchdog(w.deps, st({ networkStreak: 6 }));
    expect(w.events.filter((e) => e.startsWith("restart:"))).toEqual(["restart:anon@default"]);
    expect(r.alerted).toBe(true);
    expect(r.result.outcome).toBe("down");
    expect(r.networkStreak).toBe(7); // still a network result: the next run repairs again (backoff and cap permitting)
    expect(w.logs.some((l) => l.msg.includes("7 runs in a row"))).toBe(true);
  });

  test("a streak of 5: the sixth network issue is still just logged", async () => {
    const w = world({ probes: [false, false], network: "network" });
    const r = await runWatchdog(w.deps, st({ networkStreak: 5 }));
    expect(r.result.outcome).toBe("network");
    expect(r.networkStreak).toBe(6);
    expect(w.events).not.toContain("restart:anon@default");
  });

  test("the streak resets when the site is up, and after a repair that worked", async () => {
    expect((await runWatchdog(world({ probes: [true] }).deps, st({ networkStreak: 9 }))).networkStreak).toBe(0);
    expect((await runWatchdog(world({ probes: [false, false, true], network: "network" }).deps, st({ networkStreak: 6 }))).networkStreak).toBe(0);
  });
});

describe("restart backoff (B-I2)", () => {
  test("within the backoff: no restart and no wait, but the re-check and the alert still run", async () => {
    const w = world({ probes: DOWN4 });
    const r = await runWatchdog(w.deps, st({ lastRestartAt: NOW - 10 * MIN, restartBackoffMs: RESTART_BACKOFF_INITIAL_MS }));
    expect(w.events).toEqual(["probe:down", "probe:down", "network", "probe:down", "probe:down", "alert"]);
    expect(r).toMatchObject({ alerted: true, lastRestartAt: NOW - 10 * MIN, restartBackoffMs: RESTART_BACKOFF_INITIAL_MS });
    expect(w.logs.some((l) => l.msg.includes("not restarting"))).toBe(true);
  });

  test("the first restart that does not help starts the backoff at 30 minutes", async () => {
    expect(RESTART_BACKOFF_INITIAL_MS).toBe(30 * MIN);
    const r = await runWatchdog(world({ probes: DOWN4 }).deps, st());
    expect(r).toMatchObject({ lastRestartAt: NOW, restartBackoffMs: 30 * MIN });
  });

  test("each further restart that does not help doubles it", async () => {
    const w = world({ probes: DOWN4 });
    const r = await runWatchdog(w.deps, st({ lastRestartAt: NOW - 31 * MIN, restartBackoffMs: 30 * MIN }));
    expect(w.events).toEqual(expect.arrayContaining(BOTH));
    expect(r).toMatchObject({ lastRestartAt: NOW, restartBackoffMs: 60 * MIN });
  });

  test("capped at 4 hours", async () => {
    expect(RESTART_BACKOFF_MAX_MS).toBe(4 * HOUR);
    const r = await runWatchdog(world({ probes: DOWN4 }).deps, st({ lastRestartAt: NOW - 5 * HOUR, restartBackoffMs: 3 * HOUR }));
    expect(r.restartBackoffMs).toBe(4 * HOUR);
    const r2 = await runWatchdog(world({ probes: DOWN4 }).deps, st({ lastRestartAt: NOW - 5 * HOUR, restartBackoffMs: 4 * HOUR }));
    expect(r2.restartBackoffMs).toBe(4 * HOUR);
  });

  test("up resets the backoff only once the site has stayed up for a whole window", async () => {
    const inside = await runWatchdog(world({ probes: [true] }).deps, st({ lastRestartAt: NOW - HOUR, restartBackoffMs: 2 * HOUR }));
    expect(inside).toMatchObject({ restartBackoffMs: 2 * HOUR, lastRestartAt: NOW - HOUR });
    const after = await runWatchdog(world({ probes: [true] }).deps, st({ lastRestartAt: NOW - 31 * MIN, restartBackoffMs: 30 * MIN }));
    expect(after).toMatchObject({ restartBackoffMs: 0, lastRestartAt: NOW - 31 * MIN });
  });

  test("recovered after a real restart keeps at least the initial backoff (R1)", async () => {
    const fixed = await runWatchdog(world({ probes: [false, false, true] }).deps, st({ lastRestartAt: NOW - 3 * HOUR, restartBackoffMs: 2 * HOUR }));
    expect(fixed).toMatchObject({ restartBackoffMs: 2 * HOUR, lastRestartAt: NOW });
    const first = await runWatchdog(world({ probes: [false, false, true] }).deps, st());
    expect(first).toMatchObject({ restartBackoffMs: RESTART_BACKOFF_INITIAL_MS, lastRestartAt: NOW });
  });

  test("a site that comes back without a restart is recovered, and the backoff is kept (still inside its window)", async () => {
    const w = world({ probes: [false, false, true] });
    const r = await runWatchdog(w.deps, st({ lastRestartAt: NOW - MIN, restartBackoffMs: HOUR }));
    expect(r.result.outcome).toBe("recovered");
    expect(r.result.detail).toContain("without a restart");
    expect(r).toMatchObject({ restartBackoffMs: HOUR, lastRestartAt: NOW - MIN });
  });

  /** Feeds each run's result into the next, like the timer and the state file would. */
  function carry(state: WatchdogState, r: Awaited<ReturnType<typeof runWatchdog>>): WatchdogState {
    return { ...state, lastAlertAt: r.lastAlertAt, networkStreak: r.networkStreak, lastRestartAt: r.lastRestartAt, restartBackoffMs: r.restartBackoffMs };
  }

  test("flapping, R1: down, restart, recovered; 10 minutes later down again: no restart, but the re-check and the alert run", async () => {
    const run1 = world({ probes: [false, false, true] });
    const r1 = await runWatchdog(run1.deps, st());
    expect(r1.result.outcome).toBe("recovered");
    expect(run1.events).toEqual(expect.arrayContaining(BOTH));

    const run2 = world({ probes: DOWN4, at: NOW + 10 * MIN });
    const r2 = await runWatchdog(run2.deps, carry(st(), r1));
    expect(run2.events).toEqual(["probe:down", "probe:down", "network", "probe:down", "probe:down", "alert"]);
    expect(r2.result.outcome).toBe("down");
    expect(r2.alerted).toBe(true);
  });

  test("alternating up and down runs restart at most once per backoff window", async () => {
    let state = st({ alerts: OFF });
    const restarts: number[] = [];
    for (let i = 0; i < 24; i++) {
      const at = NOW + i * 10 * MIN;
      // Even runs: down, and back up only after a restart. Odd runs: up.
      const w = world({ probes: i % 2 === 0 ? [false, false, false, false] : [true], at });
      const deps = w.deps;
      if (i % 2 === 0) {
        let restarted = false;
        const restart = deps.restart;
        deps.restart = async (u, ms) => ((restarted = true), restart(u, ms));
        const probe = deps.probe;
        deps.probe = async () => (restarted ? { up: true, detail: "HTTP 200" } : probe());
      }
      const r = await runWatchdog(deps, state);
      if (w.events.includes("restart:anon@default")) restarts.push(at);
      state = carry(state, r);
    }
    expect(restarts.length).toBeGreaterThan(1);
    for (let i = 1; i < restarts.length; i++) expect(restarts[i]! - restarts[i - 1]!).toBeGreaterThanOrEqual(RESTART_BACKOFF_INITIAL_MS);
    expect(restarts.length).toBeLessThanOrEqual(24 * 10 * MIN / RESTART_BACKOFF_INITIAL_MS);
  });

  test("a lastRestartAt in the future (the clock stepped back) does not block the restart", async () => {
    const w = world({ probes: DOWN4 });
    const r = await runWatchdog(w.deps, st({ lastRestartAt: NOW + HOUR, restartBackoffMs: 4 * HOUR }));
    expect(w.events).toEqual(expect.arrayContaining(BOTH));
    expect(r.lastRestartAt).toBe(NOW);
  });
});

describe("withWatchdogLock (M3)", () => {
  test("runs the check holding WATCHDOG_LOCK, then releases it", async () => {
    const sys = new FakeSys();
    const logs: string[] = [];
    let held = false;
    const r = await withWatchdogLock(sys, (_l, m) => logs.push(m), async () => ((held = await sys.exists(WATCHDOG_LOCK)), 42));
    expect(r).toBe(42);
    expect(held).toBe(true);
    expect(await sys.exists(WATCHDOG_LOCK)).toBe(false);
    expect(logs).toEqual([]);
  });

  test("another run in progress: logged, returns null at once, the lock left alone", async () => {
    const sys = new FakeSys().seedFile(WATCHDOG_LOCK, "123 456\n", 0o600);
    const logs: string[] = [];
    let ran = false;
    const started = Date.now();
    const r = await withWatchdogLock(sys, (_l, m) => logs.push(m), async () => ((ran = true), 1));
    expect(r).toBeNull();
    expect(ran).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(logs).toEqual(["another watchdog run is in progress"]);
    expect(await sys.exists(WATCHDOG_LOCK)).toBe(true);
  });

  test("an EBUSY from another lock inside the run is not mistaken for a concurrent run", async () => {
    const sys = new FakeSys();
    const busy = Object.assign(new Error("busy"), { code: "EBUSY", path: STATE_LOCK });
    await expect(withWatchdogLock(sys, () => {}, async () => Promise.reject(busy))).rejects.toBe(busy);
  });
});

describe("alert settings re-read before alerting (M2)", () => {
  test("alerts turned off during the run: no alert", async () => {
    const w = world({ probes: DOWN4 });
    let reads = 0;
    w.deps.alertsNow = async () => (reads++, { alerts: OFF, lastAlertAt: null });
    const r = await runWatchdog(w.deps, st({ alerts: ON }));
    expect(reads).toBe(1);
    expect(w.events).not.toContain("alert");
    expect(r.alerted).toBe(false);
    expect(r.result.outcome).toBe("down");
  });

  test("the alert goes to the re-read server and topic, and the re-read lastAlertAt is capped", async () => {
    const other: AlertsConfig = { enabled: true, server: "https://ntfy.example.org", topic: "zyxwvutsrqponmlkjihgfedc" };
    const w = world({ probes: DOWN4 });
    const sent: AlertsConfig[] = [];
    w.deps.alert = async (a) => void sent.push(a);
    w.deps.alertsNow = async () => ({ alerts: other, lastAlertAt: null });
    expect((await runWatchdog(w.deps, st({ alerts: OFF }))).alerted).toBe(true);
    expect(sent).toEqual([other]);

    const w2 = world({ probes: DOWN4 });
    w2.deps.alertsNow = async () => ({ alerts: ON, lastAlertAt: NOW });
    const r2 = await runWatchdog(w2.deps, st({ lastAlertAt: null }));
    expect(w2.events).not.toContain("alert");
    expect(r2.lastAlertAt).toBe(NOW);
  });

  test("a re-read that fails: logged, no alert", async () => {
    const w = world({ probes: DOWN4 });
    w.deps.alertsNow = async () => {
      throw new Error("config.json is not valid JSON");
    };
    const r = await runWatchdog(w.deps, st());
    expect(r.alerted).toBe(false);
    expect(w.events).not.toContain("alert");
    expect(w.logs.some((l) => l.level === "warn" && l.msg.includes("not valid JSON"))).toBe(true);
  });

  test("not re-read when the site is up", async () => {
    const w = world({ probes: [true] });
    w.deps.alertsNow = async () => {
      throw new Error("must not be called");
    };
    expect((await runWatchdog(w.deps, st())).result.outcome).toBe("up");
  });
});

test("setup and uninstall wait for a running check longer than the unit can run (B11)", () => {
  expect(WATCHDOG_LOCK_WAIT_MS).toBe((WATCHDOG_TIMEOUT_START_MIN + 1) * 60_000);
});

describe("runWatchdog: config check before each restart (final review I1)", () => {
  const restarts = (events: string[]) => events.filter((e) => e.startsWith("restart:"));

  test("both configs valid: each is checked with its deadline, then both restart", async () => {
    const w = world({ probes: [false, false, true] });
    const r = await runWatchdog(w.deps, st());
    expect(w.checks).toEqual([
      { unit: "anon@default", timeoutMs: TIMEOUTS.verifyConfig },
      { unit: "nginx", timeoutMs: TIMEOUTS.nginxTest },
    ]);
    expect(restarts(w.events)).toEqual(BOTH);
    expect(r.result.outcome).toBe("recovered");
  });

  test("nginx config invalid: nginx is not restarted, anon still is", async () => {
    const w = world({ probes: DOWN4, badConfig: { nginx: "nginx -t failed: unknown directive" } });
    const r = await runWatchdog(w.deps, st());
    expect(restarts(w.events)).toEqual(["restart:anon@default"]);
    expect(w.logs.some((l) => l.msg === "config invalid, not restarting nginx: nginx -t failed: unknown directive")).toBe(true);
    expect(w.events).toContain(`sleep:${RECHECK_DELAY_MS}`); // anon was restarted, so wait before the re-check
    expect(w.events).toContain("alert");
    expect(r.lastRestartAt).toBe(NOW);
    expect(r.result.detail).toContain("still down after restarting anon");
    expect(r.result.detail).toContain("config invalid: nginx");
  });

  test("anon config invalid: anon is not restarted", async () => {
    const w = world({ probes: DOWN4, network: "local", badConfig: { "anon@default": "anon rejected anonrc" } });
    const r = await runWatchdog(w.deps, st());
    expect(restarts(w.events)).toEqual([]);
    expect(w.logs.some((l) => l.msg === "config invalid, not restarting anon@default: anon rejected anonrc")).toBe(true);
    // Like a skipped restart: no wait, the re-check and the alert still run, the backoff is unchanged.
    expect(w.events.some((e) => e.startsWith("sleep:"))).toBe(false);
    expect(w.events.filter((e) => e.startsWith("probe:")).length).toBe(4);
    expect(w.events).toContain("alert");
    expect(r.lastRestartAt).toBeNull();
    expect(r.restartBackoffMs).toBe(0);
    expect(r.result.outcome).toBe("down");
  });

  test("both invalid: nothing restarts; a site that comes back is recovered without a restart", async () => {
    const w = world({ probes: [false, false, true], badConfig: { "anon@default": "bad", nginx: "bad" } });
    const r = await runWatchdog(w.deps, st({ restartBackoffMs: RESTART_BACKOFF_INITIAL_MS, lastRestartAt: NOW - 3 * 3_600_000 }));
    expect(restarts(w.events)).toEqual([]);
    expect(r.result).toMatchObject({ outcome: "recovered" });
    expect(r.result.detail).toContain("up again without a restart");
  });

  test("a check that throws counts as invalid", async () => {
    const w = world({ probes: DOWN4 });
    w.deps.checkConfig = async (unit) => {
      if (unit === "nginx") throw new Error("spawn failed");
      return null;
    };
    await runWatchdog(w.deps, st());
    expect(restarts(w.events)).toEqual(["restart:anon@default"]);
    expect(w.logs.some((l) => l.msg === "config invalid, not restarting nginx: spawn failed")).toBe(true);
  });

  test("the backoff window still comes first: no check runs for a skipped restart", async () => {
    const w = world({ probes: DOWN4 });
    await runWatchdog(w.deps, st({ lastRestartAt: NOW - 60_000, restartBackoffMs: RESTART_BACKOFF_INITIAL_MS }));
    expect(w.checks).toEqual([]);
  });
});

describe("runWatchdog: the log says restarting only when a restart happens (E2E run 1)", () => {
  const DOWN = "site down (timeout after 60000ms)";
  const restarts = (events: string[]) => events.filter((e) => e.startsWith("restart:"));
  const claimsRestart = (msg: string) => /(?:^|; )restarting /.test(msg);
  const decision = (logs: { level: LogLevel; msg: string }[]) => logs.filter((l) => l.msg.startsWith(DOWN) || l.msg.startsWith("the hosts list"));

  test("a restart: one warning names the units restarted", async () => {
    const w = world({ probes: DOWN4 });
    await runWatchdog(w.deps, st({ alerts: OFF }));
    expect(decision(w.logs)).toEqual([{ level: "warn", msg: `${DOWN} but the network is fine; restarting anon and nginx` }]);
  });

  test("the backoff skips it: one warning says not restarting yet, and why", async () => {
    const w = world({ probes: DOWN4 });
    await runWatchdog(w.deps, st({ alerts: OFF, lastRestartAt: NOW - MIN, restartBackoffMs: RESTART_BACKOFF_INITIAL_MS }));
    expect(decision(w.logs)).toEqual([
      { level: "warn", msg: `${DOWN} but the network is fine; not restarting yet: the last restart was 1 min ago (wait is now 30 min)` },
    ]);
    expect(w.logs.some((l) => claimsRestart(l.msg))).toBe(false);
  });

  test("a local fault inside the backoff says not restarting yet", async () => {
    const w = world({ probes: DOWN4, network: "local" });
    await runWatchdog(w.deps, st({ alerts: OFF, lastRestartAt: NOW - 5 * MIN, restartBackoffMs: 60 * MIN }));
    expect(decision(w.logs)).toEqual([
      {
        level: "warn",
        msg: `${DOWN} and the local anon client is at fault (anon@default is failed); not restarting yet: the last restart was 5 min ago (wait is now 60 min)`,
      },
    ]);
  });

  test("a long network streak inside the backoff says not restarting yet", async () => {
    const w = world({ probes: DOWN4, network: "network" });
    await runWatchdog(w.deps, st({ alerts: OFF, networkStreak: NETWORK_STREAK_LIMIT, lastRestartAt: NOW - 2 * MIN, restartBackoffMs: 30 * MIN }));
    expect(decision(w.logs)).toEqual([
      {
        level: "warn",
        msg:
          `the hosts list has been unreachable for ${NETWORK_STREAK_LIMIT + 1} runs in a row (every signer unreachable); ` +
          "treating it as a local client fault; not restarting yet: the last restart was 2 min ago (wait is now 30 min)",
      },
    ]);
    expect(w.logs.some((l) => claimsRestart(l.msg))).toBe(false);
  });

  test("one config invalid: the line names only the unit restarted", async () => {
    const w = world({ probes: DOWN4, badConfig: { nginx: "nginx -t failed: unknown directive" } });
    await runWatchdog(w.deps, st({ alerts: OFF }));
    expect(decision(w.logs)).toEqual([{ level: "warn", msg: `${DOWN} but the network is fine; restarting anon` }]);
  });

  test("both configs invalid: one warning says nothing is restarted", async () => {
    const w = world({ probes: DOWN4, badConfig: { "anon@default": "bad", nginx: "bad" } });
    await runWatchdog(w.deps, st({ alerts: OFF }));
    expect(restarts(w.events)).toEqual([]);
    expect(decision(w.logs)).toEqual([
      { level: "warn", msg: `${DOWN} but the network is fine; not restarting: the config of anon and nginx is invalid` },
    ]);
    expect(w.logs.some((l) => claimsRestart(l.msg))).toBe(false);
  });

  test("the only unit's config invalid (local fault): says not restarting", async () => {
    const w = world({ probes: DOWN4, network: "local", badConfig: { "anon@default": "anon rejected anonrc" } });
    await runWatchdog(w.deps, st({ alerts: OFF }));
    expect(decision(w.logs)).toEqual([
      { level: "warn", msg: `${DOWN} and the local anon client is at fault (anon@default is failed); not restarting: the config of anon is invalid` },
    ]);
  });
});
