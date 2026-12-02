import { describe, expect, test } from "bun:test";
import { PATHS } from "../src/paths";
import { checkAnonVersion } from "../src/system/detect";
import { applyAnonrc } from "../src/system/anonrc";
import { installNginxSite, removeNginxSite } from "../src/system/nginx";
import { installWatchdog, isActive, removeWatchdog, restartUnit, watchdogServiceUnit } from "../src/system/systemd";
import { TIMEOUTS, WATCHDOG_WORST_CASE_MS } from "../src/system/timeouts";
import { LIVE_SIGNERS } from "@anyone-tools/hosts-list";
import { ALERT_ATTEMPTS, HTTPS_TIMEOUT_MS, SOCKS_TIMEOUT_MS } from "../src/alerts";
import { DEFAULT_KILL_GRACE_MS, DEFAULT_LOCK_TIMEOUT_MS } from "../src/sys";
import { PROBE_ATTEMPTS, RECHECK_DELAY_MS, RESTART_UNITS } from "../src/watchdog";
import { REFRESH_SETTLE_MS, REFRESH_TIMEOUT_MS } from "../src/system/anon-control";
import { LIST_TIMEOUT_MS, SITE_TIMEOUT_MS, SOCKS_CHECK_TIMEOUT_MS } from "../src/wire";
import { FakeSys } from "./helpers/fake-sys";

const timeoutOf = (sys: FakeSys, command: string) => sys.calls.find((c) => [c.cmd, ...c.args].join(" ") === command)?.opts?.timeoutMs;

describe("explicit short timeouts", () => {
  test("the values", () => {
    expect(TIMEOUTS).toMatchObject({
      anonVersion: 15_000,
      verifyConfig: 60_000,
      nginxTest: 30_000,
      systemctlQuery: 15_000,
      systemctlChange: 60_000,
      nginxReload: 90_000,
      restartUnit: 120_000,
    });
  });

  test("anon --version", async () => {
    const sys = new FakeSys().onExec(() => ({ code: 0, stdout: "Anon version 0.4.10.2-live.\n", stderr: "" }));
    await checkAnonVersion(sys);
    expect(timeoutOf(sys, `${PATHS.anonBin} --version`)).toBe(15_000);
  });

  test("--verify-config", async () => {
    const sys = new FakeSys();
    await applyAnonrc(sys, 8091);
    const verify = sys.calls.filter((c) => c.args.includes("--verify-config"));
    expect(verify.length).toBeGreaterThan(0);
    for (const c of verify) expect(c.opts?.timeoutMs).toBe(60_000);
  });

  test("nginx -t, enable and reload-or-restart", async () => {
    const sys = new FakeSys();
    await installNginxSite(sys, 8091, { disableDefault: false });
    expect(timeoutOf(sys, "nginx -t")).toBe(30_000);
    expect(timeoutOf(sys, "systemctl enable nginx")).toBe(60_000);
    expect(timeoutOf(sys, "systemctl reload-or-restart nginx")).toBe(90_000);
    const sys2 = new FakeSys();
    await removeNginxSite(sys2, { restoreDefault: false });
    expect(timeoutOf(sys2, "nginx -t")).toBe(30_000);
    expect(timeoutOf(sys2, "systemctl reload-or-restart nginx")).toBe(90_000);
  });

  test("systemctl in the watchdog helpers", async () => {
    const sys = new FakeSys();
    await installWatchdog(sys);
    await removeWatchdog(sys);
    await isActive(sys, "nginx");
    await restartUnit(sys, "anon@default");
    await restartUnit(sys, "nginx", 90_000);
    expect(timeoutOf(sys, "systemctl daemon-reload")).toBe(60_000);
    expect(timeoutOf(sys, "systemctl enable --now anyone-host-watchdog.timer")).toBe(60_000);
    expect(timeoutOf(sys, "systemctl disable --now anyone-host-watchdog.timer")).toBe(60_000);
    expect(timeoutOf(sys, "systemctl is-active nginx")).toBe(15_000);
    expect(timeoutOf(sys, "systemctl restart anon@default")).toBe(120_000);
    expect(timeoutOf(sys, "systemctl restart nginx")).toBe(90_000);
  });

  test("the watchdog unit's TimeoutStartSec covers the worst case with room to spare", () => {
    const m = /^TimeoutStartSec=(\d+)min$/m.exec(watchdogServiceUnit());
    expect(m).not.toBeNull();
    expect(Number(m![1]) * 60_000).toBeGreaterThan(WATCHDOG_WORST_CASE_MS);
  });

  test("WATCHDOG_WORST_CASE_MS is the sum of the real per-step constants", () => {
    // An exec that times out gets SIGTERM, then SIGKILL DEFAULT_KILL_GRACE_MS later, then up to ~1 s more.
    const execOverrun = DEFAULT_KILL_GRACE_MS + 1000;
    const sum =
      PROBE_ATTEMPTS * SITE_TIMEOUT_MS + // site check, one retry
      REFRESH_TIMEOUT_MS + REFRESH_SETTLE_MS + SITE_TIMEOUT_MS + // descriptor refresh, its settle wait, one more check
      SOCKS_CHECK_TIMEOUT_MS + // local client: anon's SOCKS port
      TIMEOUTS.systemctlQuery + execOverrun + // local client: systemctl is-active anon@default
      LIVE_SIGNERS.length * LIST_TIMEOUT_MS + // hosts list, each signer in turn
      RESTART_UNITS.reduce((t, u) => t + u.checkTimeoutMs + execOverrun + u.timeoutMs + execOverrun, 0) + // check, then restart: anon@default, then nginx
      RECHECK_DELAY_MS + // wait before the re-check
      REFRESH_TIMEOUT_MS + REFRESH_SETTLE_MS + // descriptor refresh after the restart, its settle wait
      PROBE_ATTEMPTS * SITE_TIMEOUT_MS + // re-check, one retry
      ALERT_ATTEMPTS * Math.max(HTTPS_TIMEOUT_MS, SOCKS_TIMEOUT_MS) + // alert, one retry
      DEFAULT_LOCK_TIMEOUT_MS; // STATE_LOCK wait for the final save
    expect(sum).toBe(WATCHDOG_WORST_CASE_MS);
    expect(WATCHDOG_WORST_CASE_MS).toBe(1_018_000);
    expect(DEFAULT_KILL_GRACE_MS).toBe(5_000);
  });
});
