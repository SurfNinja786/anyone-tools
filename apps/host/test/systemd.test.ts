import { describe, expect, test } from "bun:test";
import { posix } from "node:path";
import { PATHS, PUBLISH_LOCK, RUN_DIR, STATE_LOCK } from "../src/paths";
import {
  ANON_UNIT,
  installWatchdog,
  isActive,
  removeWatchdog,
  restartUnit,
  foreignWatchdogUnits,
  stopUnit,
  tryRestartUnit,
  unitLastExit,
  watchdogServiceUnit,
  watchdogTimerUnit,
} from "../src/system/systemd";
import { TIMEOUTS } from "../src/system/timeouts";
import { FakeSys } from "./helpers/fake-sys";

describe("unit files", () => {
  test("the service is a hardened oneshot that runs the hidden watchdog command", () => {
    const u = watchdogServiceUnit();
    for (const line of [
      "Type=oneshot",
      `ExecStart=${PATHS.binary} watchdog`,
      "After=network-online.target anon@default.service nginx.service",
      "TimeoutStartSec=20min",
      "NoNewPrivileges=true",
      "ProtectSystem=strict",
      `ReadWritePaths=${PATHS.stateDir}`,
      // Final review I1: nginx -t opens nginx's log files for writing; "-" ignores a missing folder.
      "ReadWritePaths=-/var/log/nginx",
      // E2E run 2: the descriptor refresh connects to anon's control socket /run/anon/control.
      "ReadWritePaths=-/run/anon",
      "RuntimeDirectory=anyone-host",
      "RuntimeDirectoryMode=0700",
      "RuntimeDirectoryPreserve=yes",
      "ProtectHome=true",
      "PrivateTmp=true",
      "PrivateDevices=true",
      "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
      "ProtectKernelLogs=yes",
      "ProtectClock=yes",
      "ProtectHostname=yes",
      "RestrictSUIDSGID=yes",
      "RestrictRealtime=yes",
      "SystemCallArchitectures=native",
      "UMask=0077",
    ]) {
      expect(u).toContain(`${line}\n`);
    }
    expect(u).not.toContain("[Install]"); // the timer starts it
    expect(u).not.toMatch(/^MemoryDenyWriteExecute=/m); // it breaks Bun's JIT
  });
  test("the binary is called by its absolute path; the locks live in the unit's runtime directory", () => {
    expect(PATHS.binary).toBe("/usr/local/bin/anyone-host");
    expect(posix.dirname(STATE_LOCK)).toBe(RUN_DIR);
    expect(posix.dirname(PUBLISH_LOCK)).toBe(RUN_DIR);
    expect(RUN_DIR).toBe("/run/anyone-host"); // RuntimeDirectory=anyone-host
    // The only writable path under /run is anon's socket folder; the locks use RuntimeDirectory=.
    expect(watchdogServiceUnit().match(/^ReadWritePaths=.*\/run.*$/gm)).toEqual(["ReadWritePaths=-/run/anon"]);
  });
  test("the timer runs every 10 minutes", () => {
    const t = watchdogTimerUnit();
    expect(t).toContain("OnBootSec=5min\n");
    expect(t).toContain("OnUnitActiveSec=10min\n");
    expect(t).toContain("WantedBy=timers.target\n");
  });
  test("restarts and checks use anon@default", () => {
    expect(ANON_UNIT).toBe("anon@default");
  });
});

describe("installWatchdog / removeWatchdog", () => {
  test("writes both units 0644, reloads systemd, enables and starts the timer", async () => {
    const sys = new FakeSys();
    await installWatchdog(sys);
    expect(sys.text(PATHS.watchdogService)).toBe(watchdogServiceUnit());
    expect(sys.text(PATHS.watchdogTimer)).toBe(watchdogTimerUnit());
    expect((await sys.stat(PATHS.watchdogTimer))?.mode).toBe(0o644);
    expect(sys.commands()).toEqual(["systemctl daemon-reload", "systemctl enable --now anyone-host-watchdog.timer"]);
  });
  test("remove stops the timer, deletes both units, reloads, and tolerates a timer that is already gone", async () => {
    const sys = new FakeSys().onExec((cmd, args) => (args[0] === "disable" ? { code: 1, stdout: "", stderr: "not loaded" } : undefined));
    await installWatchdog(sys);
    await removeWatchdog(sys);
    expect(await sys.exists(PATHS.watchdogService)).toBe(false);
    expect(await sys.exists(PATHS.watchdogTimer)).toBe(false);
    expect(sys.commands().slice(-3)).toEqual([
      "systemctl disable --now anyone-host-watchdog.timer",
      "systemctl stop anyone-host-watchdog.service",
      "systemctl daemon-reload",
    ]);
  });
  test("remove also stops a watchdog run in progress, with the systemctlChange deadline; non-zero is fine", async () => {
    const sys = new FakeSys().onExec((_c, args) => (args[0] === "stop" ? { code: 5, stdout: "", stderr: "not loaded" } : undefined));
    await removeWatchdog(sys);
    const stop = sys.calls.find((c) => c.args.join(" ") === "stop anyone-host-watchdog.service");
    expect(stop?.opts?.timeoutMs).toBe(60_000);
  });
  test("a stop that times out is a failure and leaves the units", async () => {
    const sys = new FakeSys().onExec((_c, args) => (args[0] === "stop" ? { code: 124, stdout: "", stderr: "", timedOut: true } : undefined));
    await installWatchdog(sys);
    await expect(removeWatchdog(sys)).rejects.toThrow(/stop anyone-host-watchdog.service timed out/);
    expect(await sys.exists(PATHS.watchdogService)).toBe(true);
  });
  test("a disable that times out is a failure and leaves the units, so a re-run can finish", async () => {
    const sys = new FakeSys().onExec((_c, args) => (args[0] === "disable" ? { code: 124, stdout: "", stderr: "", timedOut: true } : undefined));
    await installWatchdog(sys);
    await expect(removeWatchdog(sys)).rejects.toThrow(/timed out/);
    expect(await sys.exists(PATHS.watchdogService)).toBe(true);
    expect(await sys.exists(PATHS.watchdogTimer)).toBe(true);
  });
});

describe("systemctl helpers", () => {
  test("isActive returns systemctl's word even with a non-zero exit", async () => {
    const sys = new FakeSys().onExec((_c, args) =>
      args[1] === "nginx" ? { code: 3, stdout: "inactive\n", stderr: "" } : { code: 0, stdout: "active\n", stderr: "" },
    );
    expect(await isActive(sys, ANON_UNIT)).toBe("active");
    expect(await isActive(sys, "nginx")).toBe("inactive");
    expect(sys.commands()[0]).toBe("systemctl is-active anon@default");
  });
  test("isActive says unknown when systemctl prints nothing", async () => {
    const sys = new FakeSys().onExec(() => ({ code: 1, stdout: "", stderr: "" }));
    expect(await isActive(sys, "x")).toBe("unknown");
  });
  test("isActive says unknown after a timeout, whatever was printed", async () => {
    const sys = new FakeSys().onExec(() => ({ code: 124, stdout: "active\n", stderr: "", timedOut: true }));
    expect(await isActive(sys, ANON_UNIT)).toBe("unknown");
  });
  test("restartUnit throws on a timeout", async () => {
    const sys = new FakeSys().onExec(() => ({ code: 124, stdout: "", stderr: "", timedOut: true }));
    await expect(restartUnit(sys, ANON_UNIT)).rejects.toThrow(/timed out/);
  });
  test("restartUnit runs systemctl restart and throws on failure", async () => {
    const sys = new FakeSys().onExec(() => ({ code: 1, stdout: "", stderr: "Job failed" }));
    await expect(restartUnit(sys, ANON_UNIT)).rejects.toThrow(/Job failed/);
    expect(sys.commands()).toEqual(["systemctl restart anon@default"]);
  });
});

describe("unitLastExit", () => {
  test("reads Result and ExecMainStatus from systemctl show", async () => {
    const sys = new FakeSys().onExec((cmd, args) =>
      cmd === "systemctl" && args[0] === "show" ? { code: 0, stdout: "ExecMainStatus=226\nResult=exit-code\n", stderr: "" } : undefined,
    );
    expect(await unitLastExit(sys, "anyone-host-watchdog.service")).toEqual({ result: "exit-code", status: 226 });
    expect(sys.calls[0]).toMatchObject({
      args: ["show", "anyone-host-watchdog.service", "--property=Result,ExecMainStatus"],
      opts: { timeoutMs: TIMEOUTS.systemctlQuery },
    });
  });
  test("null after a timeout, a failure or unreadable output", async () => {
    expect(await unitLastExit(new FakeSys().onExec(() => ({ code: 124, stdout: "", stderr: "", timedOut: true })), "x")).toBeNull();
    expect(await unitLastExit(new FakeSys().onExec(() => ({ code: 1, stdout: "", stderr: "" })), "x")).toBeNull();
    expect(await unitLastExit(new FakeSys(), "x")).toBeNull();
  });
});

describe("Phase 5b review helpers", () => {
  test("foreignWatchdogUnits: only files without our header", async () => {
    const sys = new FakeSys();
    expect(await foreignWatchdogUnits(sys)).toEqual([]);
    sys.seedFile(PATHS.watchdogService, watchdogServiceUnit()).seedFile(PATHS.watchdogTimer, "[Timer]\nOnCalendar=daily\n");
    expect(await foreignWatchdogUnits(sys)).toEqual([PATHS.watchdogTimer]);
  });
  test("tryRestartUnit and stopUnit use systemctl with the change deadline", async () => {
    const sys = new FakeSys();
    await tryRestartUnit(sys, "anon@default");
    await stopUnit(sys, "anon@default");
    expect(sys.calls.map((c) => [c.cmd, ...c.args, c.opts?.timeoutMs])).toEqual([
      ["systemctl", "try-restart", "anon@default", TIMEOUTS.systemctlChange],
      ["systemctl", "stop", "anon@default", TIMEOUTS.systemctlChange],
    ]);
  });
});
