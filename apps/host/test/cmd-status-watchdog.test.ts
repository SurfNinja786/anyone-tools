import { describe, expect, test } from "bun:test";
import { LIVE_SIGNERS, type FetchedHostsList } from "@anyone-tools/hosts-list";
import { DOWN_ALERT } from "../src/alerts";
import { parseArgs } from "../src/cli";
import { statusCommand } from "../src/commands/status";
import { configProblem, watchdogCommand } from "../src/commands/watchdog";
import { PATHS, RUN_DIR, STATE_LOCK, WATCHDOG_LOCK } from "../src/paths";
import { defaultState, loadState, RESTART_BACKOFF_INITIAL_MS, saveState, updateState, type HostState } from "../src/state";
import { VERIFY_ARGS } from "../src/system/anonrc";
import { nginxSiteConfig } from "../src/system/nginx";
import { SETUP_RERUN_HINT, staleSettings, watchdogServiceUnit, watchdogTimerUnit } from "../src/system/systemd";
import { TIMEOUTS } from "../src/system/timeouts";
import { RECHECK_DELAY_MS } from "../src/watchdog";
import { REFRESH_SETTLE_MS } from "../src/system/anon-control";
import { fakeNet } from "./helpers/fake-net";
import { makeCtx } from "./helpers/ctx";
import { FakeSys } from "./helpers/fake-sys";

const ADDRESS = LIVE_SIGNERS[0];
const OTHER = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone";
const ALERTS_ON = { enabled: true, server: "https://ntfy.sh", topic: "abcdefghijklmnopqrstuvwx" };
const list = (entries: { domain: string; address: string }[]): FetchedHostsList => ({
  published: new Date(0),
  validUntil: new Date(0),
  signer: LIVE_SIGNERS[0],
  entries,
  dropped: [],
  rejected: [],
});

async function stateSys(extra: Partial<HostState> = {}): Promise<FakeSys> {
  const sys = new FakeSys().onExec((cmd, args) =>
    cmd === "systemctl" && args[0] === "is-active" ? { code: args[1] === "nginx" ? 3 : 0, stdout: args[1] === "nginx" ? "inactive\n" : "active\n", stderr: "" } : undefined,
  );
  await saveState(sys, { ...defaultState(), port: 8091, address: ADDRESS, ...extra });
  return sys;
}

const CHECKING = "Checking through the Anyone network (this can take a minute)…";

describe("status", () => {
  test("shows the site, name, watchdog (with its age), services and alerts", async () => {
    const sys = await stateSys({
      name: "mysite.anyone",
      lastCheck: { at: Date.UTC(2026, 10, 28, 11, 50), outcome: "up", detail: "HTTP 200 in 900 ms" },
    });
    const probed: string[] = [];
    const t = makeCtx({
      sys,
      anyone: {
        probe: async (a) => (probed.push(a), { up: true, detail: "HTTP 200 in 800 ms" }),
        fetchList: async () => list([{ domain: "mysite.anyone", address: ADDRESS }]),
        networkCheck: async () => {
          throw new Error("not needed when the site is up");
        },
      },
    });
    expect(await statusCommand(t.ctx, parseArgs(["status"]))).toBe(0);
    expect(probed).toEqual([ADDRESS]);
    expect(t.out).toEqual([
      CHECKING,
      "Site:      up (HTTP 200 in 800 ms, checked through the Anyone network)",
      `Address:   http://${ADDRESS}`,
      "Name:      mysite.anyone (live)",
      "Watchdog:  2026-11-28T11:50:00.000Z (10 min ago): up (HTTP 200 in 900 ms)",
      "Services:  anon@default active, nginx inactive, watchdog timer active",
      "Alerts:    off",
    ]);
  });

  test("a watchdog result older than 30 minutes is flagged", async () => {
    const sys = await stateSys({ lastCheck: { at: Date.UTC(2026, 10, 28, 9, 0), outcome: "up", detail: "HTTP 200" } });
    const t = makeCtx({ sys });
    await statusCommand(t.ctx, parseArgs(["status"]));
    expect(t.out[4]).toBe(
      "Watchdog:  2026-11-28T09:00:00.000Z (3 h ago): up (HTTP 200). Warning: this is more than 30 minutes old; is the watchdog timer running?",
    );
  });

  test("down while the network works: DOWN, exit 1; a hosts-list failure is shown, not fatal", async () => {
    const sys = await stateSys({ name: "mysite.anyone", alerts: ALERTS_ON });
    const t = makeCtx({
      sys,
      anyone: {
        probe: async () => ({ up: false, detail: "timeout after 60000ms" }),
        networkCheck: async () => ({ state: "ok", detail: "hosts list from signer" }),
        fetchList: async () => {
          throw new Error("every signer unreachable");
        },
      },
    });
    expect(await statusCommand(t.ctx, parseArgs(["status"]))).toBe(1);
    expect(t.out[1]).toBe("Site:      DOWN (timeout after 60000ms, checked through the Anyone network)");
    expect(t.out[3]).toBe("Name:      mysite.anyone (could not fetch the hosts list: every signer unreachable)");
    expect(t.out[4]).toBe("Watchdog:  has not run yet");
    expect(t.out[6]).toBe("Alerts:    on (https://ntfy.sh)");
  });

  test("down, then a descriptor refresh, then up: reported up, exit 0, no network check", async () => {
    const probes = [false, true];
    const calls: string[] = [];
    const sleeps: number[] = [];
    const t = makeCtx({
      sys: await stateSys(),
      sleep: async (ms) => void sleeps.push(ms),
      anyone: {
        probe: async () => {
          const up = probes.shift() ?? false;
          calls.push(up ? "probe:up" : "probe:down");
          return up ? { up, detail: "HTTP 200 in 700 ms" } : { up, detail: "Proxy connection timed out" };
        },
        refreshDescriptor: async (a) => (calls.push(`refresh:${a}`), { ok: true, detail: "asked anon to fetch the site's descriptor again" }),
        networkCheck: async () => {
          throw new Error("not needed: the refresh fixed it");
        },
      },
    });
    expect(await statusCommand(t.ctx, parseArgs(["status"]))).toBe(0);
    expect(calls).toEqual(["probe:down", `refresh:${ADDRESS}`, "probe:up"]);
    expect(sleeps).toEqual([REFRESH_SETTLE_MS]);
    expect(t.out[1]).toBe("Site:      up (HTTP 200 in 700 ms, checked through the Anyone network, after refreshing its descriptor)");
  });

  test("down, refresh, still down: the second check's detail is reported", async () => {
    const details = ["first timeout", "second timeout"];
    let probes = 0;
    const t = makeCtx({
      sys: await stateSys(),
      anyone: {
        probe: async () => (probes++, { up: false, detail: details.shift() ?? "?" }),
        refreshDescriptor: async () => ({ ok: true, detail: "ok" }),
      },
    });
    expect(await statusCommand(t.ctx, parseArgs(["status"]))).toBe(1);
    expect(probes).toBe(2);
    expect(t.out[1]).toBe("Site:      DOWN (second timeout, checked through the Anyone network)");
  });

  test("down and the refresh not available: one probe only", async () => {
    let probes = 0;
    const t = makeCtx({
      sys: await stateSys(),
      anyone: {
        probe: async () => (probes++, { up: false, detail: "timeout" }),
        refreshDescriptor: async () => ({ ok: false, detail: "not available: /run/anon/control (ENOENT)" }),
      },
    });
    expect(await statusCommand(t.ctx, parseArgs(["status"]))).toBe(1);
    expect(probes).toBe(1);
  });

  test("the network unreachable: could not check, not DOWN", async () => {
    const t = makeCtx({
      sys: await stateSys(),
      anyone: {
        probe: async () => ({ up: false, detail: "timeout" }),
        networkCheck: async () => ({ state: "network", detail: "no signer answered" }),
      },
    });
    expect(await statusCommand(t.ctx, parseArgs(["status"]))).toBe(1);
    expect(t.out[1]).toBe("Site:      could not check (the Anyone network is not reachable from this server: no signer answered)");
  });

  test("the local client at fault: DOWN, naming anon@default", async () => {
    const t = makeCtx({
      sys: await stateSys(),
      anyone: {
        probe: async () => ({ up: false, detail: "timeout" }),
        networkCheck: async () => ({ state: "local", detail: "anon's SOCKS port 127.0.0.1:9050 refuses connections" }),
      },
    });
    expect(await statusCommand(t.ctx, parseArgs(["status"]))).toBe(1);
    expect(t.out[1]).toBe("Site:      DOWN (anon@default is not running properly: anon's SOCKS port 127.0.0.1:9050 refuses connections)");
  });

  test("name states: none, not listed yet, pointing elsewhere", async () => {
    const none = makeCtx({ sys: await stateSys() });
    await statusCommand(none.ctx, parseArgs(["status"]));
    expect(none.out[3]).toBe('Name:      none yet (see "sudo anyone-host name")');
    const absent = makeCtx({ sys: await stateSys({ name: "mysite.anyone" }), anyone: { fetchList: async () => list([]) } });
    await statusCommand(absent.ctx, parseArgs(["status"]));
    expect(absent.out[3]).toBe("Name:      mysite.anyone (not on the hosts list yet)");
    const other = makeCtx({
      sys: await stateSys({ name: "mysite.anyone" }),
      anyone: { fetchList: async () => list([{ domain: "mysite.anyone", address: OTHER }]) },
    });
    await statusCommand(other.ctx, parseArgs(["status"]));
    expect(other.out[3]).toBe(`Name:      mysite.anyone (points to a different address: ${OTHER})`);
  });

  test("explains a watchdog that cannot start (226/NAMESPACE)", async () => {
    const sys = (await stateSys()).onExec((cmd, args) =>
      cmd === "systemctl" && args[0] === "show" && args[1] === "anyone-host-watchdog.service"
        ? { code: 0, stdout: "Result=exit-code\nExecMainStatus=226\n", stderr: "" }
        : undefined,
    );
    const t = makeCtx({ sys });
    await statusCommand(t.ctx, parseArgs(["status"]));
    const i = t.out.findIndex((l) => l.startsWith("Watchdog:"));
    expect(t.out[i + 1]).toContain("226/NAMESPACE");
    expect(t.out[i + 1]).toContain("journalctl -u anyone-host-watchdog.service");
  });

  test("a normal last exit adds nothing", async () => {
    const sys = (await stateSys()).onExec((cmd, args) =>
      cmd === "systemctl" && args[0] === "show" ? { code: 0, stdout: "Result=success\nExecMainStatus=0\n", stderr: "" } : undefined,
    );
    const t = makeCtx({ sys });
    await statusCommand(t.ctx, parseArgs(["status"]));
    expect(t.out.length).toBe(7);
  });

  test("before setup; needs root", async () => {
    const t = makeCtx();
    expect(await statusCommand(t.ctx, parseArgs(["status"]))).toBe(1);
    expect(t.out).toEqual(["Not set up yet. Run: sudo anyone-host setup"]);
    await expect(statusCommand(makeCtx({ uid: 1000 }).ctx, parseArgs(["status"]))).rejects.toThrow(/needs root/);
  });
});

describe("watchdog command", () => {
  test("up: records the result in state", async () => {
    const sys = await stateSys();
    const t = makeCtx({ sys });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(0);
    expect((await loadState(sys)).lastCheck).toEqual({ at: sys.now(), outcome: "up", detail: "HTTP 200 in 800 ms" });
    expect(await sys.exists(WATCHDOG_LOCK)).toBe(false);
  });

  test("down with alerts on: restarts anon@default and nginx with their deadlines, alerts, saves the run", async () => {
    const sys = await stateSys({ alerts: ALERTS_ON });
    const net = fakeNet();
    const t = makeCtx({ sys, net, anyone: { probe: async () => ({ up: false, detail: "timeout" }) } });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(0);
    const restarts = sys.calls.filter((c) => c.cmd === "systemctl" && c.args[0] === "restart");
    expect(restarts.map((c) => [c.args[1], c.opts?.timeoutMs])).toEqual([
      ["anon@default", TIMEOUTS.restartUnit],
      ["nginx", TIMEOUTS.nginxReload],
    ]);
    expect(net.posts.map((p) => p.body)).toEqual([DOWN_ALERT.body]);
    const s = await loadState(sys);
    expect(s.lastCheck?.outcome).toBe("down");
    expect(s.lastAlertAt).toBe(sys.now());
    expect(s.lastRestartAt).toBe(sys.now() - RECHECK_DELAY_MS);
    expect(s.restartBackoffMs).toBe(RESTART_BACKOFF_INITIAL_MS);
  });

  test("never holds STATE_LOCK across the wait, a probe, the network check or a restart", async () => {
    const sys = await stateSys({ alerts: ALERTS_ON });
    const seen: boolean[] = [];
    const lockHeld = async () => void seen.push(await sys.exists(STATE_LOCK));
    sys.onExec((cmd, args) => {
      if (cmd === "systemctl" && args[0] === "restart") seen.push(sys.nodes.has(STATE_LOCK));
      return undefined;
    });
    const t = makeCtx({
      sys,
      net: fakeNet({ post: () => (seen.push(sys.nodes.has(STATE_LOCK)), 200) }),
      sleep: async (ms) => {
        await lockHeld();
        sys.advance(ms);
      },
      anyone: {
        probe: async () => (await lockHeld(), { up: false, detail: "timeout" }),
        networkCheck: async () => (await lockHeld(), { state: "ok", detail: "fine" }),
      },
    });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(0);
    expect(seen.length).toBe(4 + 1 + 1 + 2 + 1); // probes, network check, sleep, restarts, alert
    expect(seen.every((held) => !held)).toBe(true);
    expect((await loadState(sys)).lastCheck?.outcome).toBe("down");
  });

  test("alerts turned off during the wait: no alert (M2), and off stays saved", async () => {
    const sys = await stateSys({ alerts: ALERTS_ON });
    const net = fakeNet();
    const t = makeCtx({
      sys,
      net,
      sleep: async (ms) => {
        await updateState(sys, (s) => ({ ...s, alerts: { ...s.alerts, enabled: false } })); // "alerts off" ran meanwhile
        sys.advance(ms);
      },
      anyone: { probe: async () => ({ up: false, detail: "timeout" }) },
    });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(0);
    expect(net.posts).toEqual([]);
    const s = await loadState(sys);
    expect(s.alerts.enabled).toBe(false);
    expect(s.lastAlertAt).toBeNull();
    expect(s.lastCheck?.outcome).toBe("down");
  });

  test("keeps changes another command made while it waited", async () => {
    const sys = await stateSys();
    const t = makeCtx({
      sys,
      anyone: {
        probe: async () => ({ up: false, detail: "timeout" }),
        networkCheck: async () => {
          await saveState(sys, { ...(await loadState(sys)), name: "renamed.anyone" }); // e.g. "anyone-host name" ran meanwhile
          return { state: "network", detail: "unreachable" };
        },
      },
    });
    await watchdogCommand(t.ctx, parseArgs(["watchdog"]));
    const s = await loadState(sys);
    expect(s.name).toBe("renamed.anyone");
    expect(s.lastCheck?.outcome).toBe("network");
    expect(s.networkStreak).toBe(1);
  });

  test("uninstalled during the run: nothing is written, exit 0", async () => {
    const sys = await stateSys();
    const t = makeCtx({
      sys,
      anyone: {
        probe: async () => {
          await sys.rm(PATHS.stateDir, { recursive: true });
          return { up: true, detail: "HTTP 200" };
        },
      },
    });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(0);
    expect(await sys.exists(PATHS.stateFile)).toBe(false);
    expect(t.logs.at(-1)!.msg).toContain("uninstalled");
  });

  test("another run in progress: exit 0 without checking anything", async () => {
    const sys = (await stateSys()).seedDir(RUN_DIR, 0o700).seedFile(WATCHDOG_LOCK, "1 1\n", 0o600);
    let probes = 0;
    const t = makeCtx({ sys, anyone: { probe: async () => (probes++, { up: true, detail: "x" }) } });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(0);
    expect(probes).toBe(0);
    expect(t.logs).toEqual([{ level: "info", msg: "another watchdog run is in progress" }]);
  });

  test("not set up (no address): an error log and exit 1; corrupt state: the same", async () => {
    const t1 = makeCtx();
    expect(await watchdogCommand(t1.ctx, parseArgs(["watchdog"]))).toBe(1);
    expect(t1.logs[0]).toMatchObject({ level: "error" });
    expect(t1.logs[0]!.msg).toContain("not set up");
    expect(await t1.sys.exists(PATHS.stateFile)).toBe(false);
    const t2 = makeCtx({ sys: new FakeSys().seedFile(PATHS.stateFile, "{oops", 0o600) });
    expect(await watchdogCommand(t2.ctx, parseArgs(["watchdog"]))).toBe(1);
    expect(t2.logs[0]).toMatchObject({ level: "error" });
    expect(t2.logs[0]!.msg).toContain("not valid JSON");
  });

  test("an unexpected error inside the run: an error log, exit 1, the lock released", async () => {
    const sys = await stateSys();
    const t = makeCtx({
      sys,
      anyone: {
        probe: async () => ({ up: false, detail: "timeout" }),
        networkCheck: async () => {
          throw new Error("socket exploded");
        },
      },
    });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(1);
    expect(t.logs.at(-1)).toEqual({ level: "error", msg: "watchdog run failed: socket exploded" });
    expect(await sys.exists(WATCHDOG_LOCK)).toBe(false);
  });

  test("a state file that turns corrupt during the run: the save fails, an error log, exit 1", async () => {
    const sys = await stateSys();
    const t = makeCtx({
      sys,
      anyone: {
        probe: async () => {
          sys.seedFile(PATHS.stateFile, "{oops", 0o600);
          return { up: true, detail: "HTTP 200" };
        },
      },
    });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(1);
    expect(t.logs.at(-1)).toMatchObject({ level: "error" });
    expect(t.logs.at(-1)!.msg).toContain("could not save");
    expect(sys.text(PATHS.stateFile)).toBe("{oops");
  });
});

describe("watchdog command: config checks (final review I1)", () => {
  test("checks anon with --verify-config and nginx with nginx -t, both before any restart", async () => {
    const sys = await stateSys({ alerts: ALERTS_ON });
    const t = makeCtx({ sys, net: fakeNet(), anyone: { probe: async () => ({ up: false, detail: "timeout" }) } });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(0);
    const seq = sys.calls
      .filter((c) => c.args.includes("--verify-config") || c.cmd === "nginx" || (c.cmd === "systemctl" && c.args[0] === "restart"))
      .map((c) => [[c.cmd, ...c.args].join(" "), c.opts?.timeoutMs]);
    expect(seq).toEqual([
      [[PATHS.anonBin, ...VERIFY_ARGS].join(" "), TIMEOUTS.verifyConfig],
      ["nginx -t", TIMEOUTS.nginxTest],
      ["systemctl restart anon@default", TIMEOUTS.restartUnit],
      ["systemctl restart nginx", TIMEOUTS.nginxReload],
    ]);
  });

  test("an nginx config that nginx -t rejects: nginx is not restarted, anon is", async () => {
    const sys = await stateSys({ alerts: ALERTS_ON });
    sys.onExec((cmd, args) => (cmd === "nginx" && args[0] === "-t" ? { code: 1, stdout: "", stderr: "nginx: [emerg] unknown directive" } : undefined));
    const t = makeCtx({ sys, net: fakeNet(), anyone: { probe: async () => ({ up: false, detail: "timeout" }) } });
    expect(await watchdogCommand(t.ctx, parseArgs(["watchdog"]))).toBe(0);
    const restarted = sys.calls.filter((c) => c.cmd === "systemctl" && c.args[0] === "restart").map((c) => c.args[1]);
    expect(restarted).toEqual(["anon@default"]);
    expect(t.logs.some((l) => l.msg.startsWith("config invalid, not restarting nginx:") && l.msg.includes("unknown directive"))).toBe(true);
  });

  test("configProblem: null when valid; the reason for a failure, a timeout or an unknown unit", async () => {
    const ok = new FakeSys();
    expect(await configProblem(ok, "nginx", 1000)).toBeNull();
    expect(await configProblem(ok, "anon@default", 1000)).toBeNull();
    const bad = new FakeSys().onExec(() => ({ code: 1, stdout: "", stderr: "line 3: bad" }));
    expect(await configProblem(bad, "anon@default", 1000)).toContain("line 3: bad");
    const slow = new FakeSys().onExec(() => ({ code: 124, stdout: "", stderr: "", timedOut: true }));
    expect(await configProblem(slow, "nginx", 1000)).toContain("timed out");
    expect(await configProblem(ok, "sshd", 1000)).toContain("no config check");
  });
});

describe("settings written by an older version (final review M6)", () => {
  const current = (sys: FakeSys, port = 8091) => {
    sys.seedFile(PATHS.watchdogService, watchdogServiceUnit(), 0o644);
    sys.seedFile(PATHS.watchdogTimer, watchdogTimerUnit(), 0o644);
    sys.seedFile(PATHS.nginxSiteAvailable, nginxSiteConfig(port), 0o644);
    return sys;
  };

  test("staleSettings lists only installed files whose text differs from this version's", async () => {
    const sys = current(new FakeSys());
    expect(await staleSettings(sys, 8091)).toEqual([]);
    sys.seedFile(PATHS.watchdogService, "# Managed by anyone-host (old)\n", 0o644);
    sys.seedFile(PATHS.nginxSiteAvailable, nginxSiteConfig(8091).replace("    error_log /var/log/nginx/error.log crit;\n", ""), 0o644);
    expect(await staleSettings(sys, 8091)).toEqual([PATHS.watchdogService, PATHS.nginxSiteAvailable]);
    expect(await staleSettings(new FakeSys(), 8091)).toEqual([]); // nothing installed: nothing stale
    expect(await staleSettings(sys, null)).toEqual([PATHS.watchdogService]); // no port known: nginx not compared
  });

  test("status prints the setup hint when an installed file is out of date, and not otherwise", async () => {
    const sys = current(await stateSys());
    const t = makeCtx({ sys });
    await statusCommand(t.ctx, parseArgs(["status"]));
    expect(t.out.join("\n")).not.toContain(SETUP_RERUN_HINT);
    sys.seedFile(PATHS.watchdogTimer, "[Timer]\nOnUnitActiveSec=5min\n", 0o644);
    const t2 = makeCtx({ sys });
    await statusCommand(t2.ctx, parseArgs(["status"]));
    expect(t2.out.join("\n")).toContain(SETUP_RERUN_HINT);
    expect(t2.out.join("\n")).toContain(PATHS.watchdogTimer);
  });
});
