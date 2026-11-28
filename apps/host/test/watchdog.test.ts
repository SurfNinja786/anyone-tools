import { describe, expect, test } from "bun:test";
import type { LogLevel } from "@anyone-tools/common";
import type { AlertsConfig } from "../src/state";
import { ExecError } from "../src/sys";
import { TIMEOUTS } from "../src/system/timeouts";
import {
  ALERT_MIN_INTERVAL_MS,
  PROBE_ATTEMPTS,
  RECHECK_DELAY_MS,
  RESTART_UNITS,
  runWatchdog,
  type ProbeResult,
  type WatchdogDeps,
} from "../src/watchdog";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const HOUR = 3_600_000;
const ON: AlertsConfig = { enabled: true, server: "https://ntfy.sh", topic: "abcdefghijklmnopqrstuvwx" };
const OFF: AlertsConfig = { ...ON, enabled: false };

function world(opts: { probes: boolean[]; network?: boolean; alertFails?: boolean; restartFails?: boolean; restartTimesOut?: boolean }) {
  const probes = [...opts.probes];
  const events: string[] = [];
  const restartTimeouts: number[] = [];
  const logs: { level: LogLevel; msg: string }[] = [];
  let t = NOW;
  const deps: WatchdogDeps = {
    probe: async (): Promise<ProbeResult> => {
      const up = probes.shift() ?? false;
      events.push(`probe:${up ? "up" : "down"}`);
      return { up, detail: up ? "HTTP 200 in 500 ms" : "timeout after 60000ms" };
    },
    networkCheck: async () => {
      events.push("network");
      return { ok: opts.network ?? true, detail: opts.network === false ? "every signer unreachable" : "hosts list from signer" };
    },
    restart: async (unit, timeoutMs) => {
      events.push(`restart:${unit}`);
      restartTimeouts.push(timeoutMs);
      if (opts.restartFails && unit === "nginx") throw new Error("Job for nginx.service failed");
      if (opts.restartTimesOut && unit === "anon@default") {
        throw new ExecError("systemctl restart anon@default", 124, "", true, timeoutMs);
      }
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
  return { deps, events, logs, restartTimeouts };
}

describe("runWatchdog", () => {
  test("step 1: up on the first try, nothing else happens", async () => {
    const w = world({ probes: [true] });
    const r = await runWatchdog(w.deps, { alerts: ON, lastAlertAt: null });
    expect(w.events).toEqual(["probe:up"]);
    expect(r.result).toEqual({ at: NOW, outcome: "up", detail: "HTTP 200 in 500 ms" });
    expect(r.alerted).toBe(false);
  });

  test("step 1: one retry counts as up", async () => {
    const w = world({ probes: [false, true] });
    expect((await runWatchdog(w.deps, { alerts: ON, lastAlertAt: null })).result.outcome).toBe("up");
    expect(w.events).toEqual(["probe:down", "probe:up"]);
  });

  test("step 2: site down and hosts list unreachable means a network issue: no restart, no alert", async () => {
    const w = world({ probes: [false, false], network: false });
    const r = await runWatchdog(w.deps, { alerts: ON, lastAlertAt: null });
    expect(w.events).toEqual(["probe:down", "probe:down", "network"]);
    expect(r.result.outcome).toBe("network");
    expect(w.logs.some((l) => l.level === "warn" && l.msg.includes("network issue"))).toBe(true);
  });

  test("step 3: restart anon@default and nginx, wait 2 minutes, recover", async () => {
    const w = world({ probes: [false, false, true] });
    const r = await runWatchdog(w.deps, { alerts: ON, lastAlertAt: null });
    expect(w.events).toEqual(["probe:down", "probe:down", "network", "restart:anon@default", "restart:nginx", `sleep:${RECHECK_DELAY_MS}`, "probe:up"]);
    expect(RECHECK_DELAY_MS).toBe(120_000);
    expect(r.result).toEqual({ at: NOW + RECHECK_DELAY_MS, outcome: "recovered", detail: "up after restarting anon and nginx: HTTP 200 in 500 ms" });
  });

  test("a failed restart is logged and the check still runs", async () => {
    const w = world({ probes: [false, false, true], restartFails: true });
    expect((await runWatchdog(w.deps, { alerts: OFF, lastAlertAt: null })).result.outcome).toBe("recovered");
    expect(w.logs.some((l) => l.level === "error" && l.msg.includes("Job for nginx.service failed"))).toBe(true);
  });

  test("step 4: still down with alerts off: no alert", async () => {
    const w = world({ probes: [false, false, false, false] });
    const r = await runWatchdog(w.deps, { alerts: OFF, lastAlertAt: null });
    expect(r.result.outcome).toBe("down");
    expect(w.events).not.toContain("alert");
    expect(r.lastAlertAt).toBeNull();
  });

  test("step 4: still down with alerts on: one alert, lastAlertAt is the check time", async () => {
    const w = world({ probes: [false, false, false, false] });
    const r = await runWatchdog(w.deps, { alerts: ON, lastAlertAt: null });
    expect(w.events.filter((e) => e === "alert").length).toBe(1);
    expect(r.alerted).toBe(true);
    expect(r.lastAlertAt).toBe(NOW + RECHECK_DELAY_MS);
  });

  test("the cap: no second alert within 6 hours", async () => {
    expect(ALERT_MIN_INTERVAL_MS).toBe(6 * HOUR);
    const w = world({ probes: [false, false, false, false] });
    const r = await runWatchdog(w.deps, { alerts: ON, lastAlertAt: NOW - HOUR });
    expect(w.events).not.toContain("alert");
    expect(r.lastAlertAt).toBe(NOW - HOUR);
    expect(w.logs.some((l) => l.msg.includes("alert already sent"))).toBe(true);
  });

  test("the cap: a new alert once 6 hours have passed", async () => {
    const w = world({ probes: [false, false, false, false] });
    const r = await runWatchdog(w.deps, { alerts: ON, lastAlertAt: NOW + RECHECK_DELAY_MS - 6 * HOUR });
    expect(r.alerted).toBe(true);
  });

  test("ntfy unreachable: logged, lastAlertAt unchanged so the next run retries", async () => {
    const w = world({ probes: [false, false, false, false], alertFails: true });
    const r = await runWatchdog(w.deps, { alerts: ON, lastAlertAt: null });
    expect(r.alerted).toBe(false);
    expect(r.lastAlertAt).toBeNull();
    expect(w.logs.some((l) => l.level === "warn" && l.msg.includes("ntfy unreachable") && l.msg.includes("ETIMEDOUT"))).toBe(true);
  });

  test("a probe that throws counts as down", async () => {
    const w = world({ probes: [] });
    w.deps.probe = async () => {
      throw new Error("boom");
    };
    expect((await runWatchdog(w.deps, { alerts: OFF, lastAlertAt: null })).result.outcome).toBe("down");
  });

  test("restarts use their own deadlines: 120 s for anon@default, 90 s for nginx", async () => {
    expect(PROBE_ATTEMPTS).toBe(2);
    expect(RESTART_UNITS).toEqual([
      { unit: "anon@default", timeoutMs: TIMEOUTS.restartUnit },
      { unit: "nginx", timeoutMs: TIMEOUTS.nginxReload },
    ]);
    const w = world({ probes: [false, false, true] });
    await runWatchdog(w.deps, { alerts: OFF, lastAlertAt: null });
    expect(w.restartTimeouts).toEqual([120_000, 90_000]);
  });

  test("a restart that times out counts as failed: logged as timed out, nginx still restarted, the result recorded", async () => {
    const w = world({ probes: [false, false, false, false], restartTimesOut: true });
    const r = await runWatchdog(w.deps, { alerts: ON, lastAlertAt: null });
    expect(w.events).toContain("restart:nginx");
    expect(w.logs.some((l) => l.level === "error" && l.msg.includes("restarting anon@default failed") && l.msg.includes("timed out"))).toBe(true);
    expect(r.result.outcome).toBe("down");
    expect(r.alerted).toBe(true);
  });
});
