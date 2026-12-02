import { posix } from "node:path";
import { PATHS, RUN_DIR } from "../paths";
import { ExecError, readTextIfExists, run, type Sys, writeFileAtomic } from "../sys";
import { nginxSiteConfig } from "./nginx";
import { TIMEOUTS, WATCHDOG_TIMEOUT_START_MIN } from "./timeouts";

/** The real anon daemon. Plain anon.service is a oneshot wrapper that always reports active. */
export const ANON_UNIT = "anon@default";
export const WATCHDOG_TIMER = "anyone-host-watchdog.timer";
export const WATCHDOG_SERVICE = "anyone-host-watchdog.service";

export function watchdogServiceUnit(): string {
  return `# Managed by anyone-host.
[Unit]
Description=anyone-host watchdog: checks the .anyone site and repairs it
After=network-online.target anon@default.service nginx.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${PATHS.binary} watchdog
# Worst case about 16 min 58 s (the sum is in timeouts.ts): two 60 s checks, a descriptor refresh
# and one more check, local client checks, the hosts list (3 signers, 30 s each), config checks
# (60 s + 30 s) and restarts (120 s + 90 s), a 2 min wait, another refresh, two more checks, an
# alert with one retry.
TimeoutStartSec=${WATCHDOG_TIMEOUT_START_MIN}min

# Runs as root because it restarts anon@default and nginx. Everything else is locked down:
# the file system is read-only except the state folder, the lock folder ${RUN_DIR}, and nginx's
# log folder: the config check before a restart (nginx -t) opens nginx's log files for writing.
# The "-" lets the unit start when that folder is missing.
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=${PATHS.stateDir}
ReadWritePaths=-/var/log/nginx
# anon's control socket ${PATHS.anonControlSocket}: the watchdog sends HSFETCH there when the site
# looks down, so anon drops a stale copy of the site's descriptor. connect() on a unix socket needs
# write permission on the socket file, so its folder is listed here rather than left read-only by
# ProtectSystem=strict. The "-" lets the unit start when anon has not created it yet.
ReadWritePaths=-${posix.dirname(PATHS.anonControlSocket)}
# ${RUN_DIR}, where the locks live. Preserve=yes: without it systemd would delete the folder,
# and a running command's lock in it, every time the watchdog stops.
RuntimeDirectory=${posix.basename(RUN_DIR)}
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictNamespaces=true
LockPersonality=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
ProtectKernelLogs=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
SystemCallArchitectures=native
UMask=0077
# No MemoryDenyWriteExecute: Bun's JIT needs writable, executable memory.
`;
}

export function watchdogTimerUnit(): string {
  return `# Managed by anyone-host.
[Unit]
Description=Run the anyone-host watchdog every 10 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=10min
AccuracySec=30s

[Install]
WantedBy=timers.target
`;
}

export async function installWatchdog(sys: Sys): Promise<void> {
  await sys.mkdir("/etc/systemd/system", 0o755);
  await writeFileAtomic(sys, PATHS.watchdogService, watchdogServiceUnit(), 0o644);
  await writeFileAtomic(sys, PATHS.watchdogTimer, watchdogTimerUnit(), 0o644);
  await run(sys, "systemctl", ["daemon-reload"], { timeoutMs: TIMEOUTS.systemctlChange });
  await run(sys, "systemctl", ["enable", "--now", WATCHDOG_TIMER], { timeoutMs: TIMEOUTS.systemctlChange });
}

/** systemctl, where a non-zero exit is fine (the unit is already gone) but a timeout is not. */
async function systemctlTolerant(sys: Sys, args: string[]): Promise<void> {
  const r = await sys.exec("systemctl", args, { timeoutMs: TIMEOUTS.systemctlChange });
  if (r.timedOut) throw new ExecError(["systemctl", ...args].join(" "), r.code, r.stderr || r.stdout, true, TIMEOUTS.systemctlChange);
}

/**
 * Disables and stops the timer, then stops a watchdog run that may be in progress (so it cannot
 * restart anon or write state while uninstall removes them), then removes both units.
 */
export async function removeWatchdog(sys: Sys): Promise<void> {
  await systemctlTolerant(sys, ["disable", "--now", WATCHDOG_TIMER]);
  await systemctlTolerant(sys, ["stop", WATCHDOG_SERVICE]);
  await sys.rm(PATHS.watchdogTimer);
  await sys.rm(PATHS.watchdogService);
  await run(sys, "systemctl", ["daemon-reload"], { timeoutMs: TIMEOUTS.systemctlChange });
}

/**
 * "active", "inactive", "failed", … (systemctl exits non-zero for anything but active).
 * "unknown" when systemctl printed nothing or timed out.
 */
export async function isActive(sys: Sys, unit: string): Promise<string> {
  const r = await sys.exec("systemctl", ["is-active", unit], { timeoutMs: TIMEOUTS.systemctlQuery });
  if (r.timedOut) return "unknown";
  return r.stdout.trim().split("\n")[0] || "unknown";
}

/** `timeoutMs`: 120 s by default; pass TIMEOUTS.nginxReload for nginx. */
export async function restartUnit(sys: Sys, unit: string, timeoutMs: number = TIMEOUTS.restartUnit): Promise<void> {
  await run(sys, "systemctl", ["restart", unit], { timeoutMs });
}

/**
 * The unit's last run: systemd's Result ("success", "exit-code", ...) and the main process's exit
 * status (226 is NAMESPACE: systemd could not set up the sandbox). Null when systemctl failed,
 * timed out or printed neither.
 */
export async function unitLastExit(sys: Sys, unit: string): Promise<{ result: string; status: number } | null> {
  const r = await sys.exec("systemctl", ["show", unit, "--property=Result,ExecMainStatus"], { timeoutMs: TIMEOUTS.systemctlQuery });
  if (r.timedOut || r.code !== 0) return null;
  const props = new Map(
    r.stdout
      .split("\n")
      .map((l) => l.split("="))
      .filter((kv) => kv.length === 2)
      .map(([k, v]) => [k!.trim(), v!.trim()]),
  );
  const result = props.get("Result");
  const status = props.get("ExecMainStatus");
  if (!result || !status || !/^\d+$/.test(status)) return null;
  return { result, status: Number(status) };
}

/** Watchdog unit files that exist but lack our header; uninstall never deletes those. */
export async function foreignWatchdogUnits(sys: Sys): Promise<string[]> {
  const out: string[] = [];
  for (const path of [PATHS.watchdogService, PATHS.watchdogTimer]) {
    const text = await readTextIfExists(sys, path);
    if (text !== null && !text.startsWith("# Managed by anyone-host.")) out.push(path);
  }
  return out;
}

/** `systemctl try-restart`: restarts the unit only if it is running. */
export async function tryRestartUnit(sys: Sys, unit: string): Promise<void> {
  await run(sys, "systemctl", ["try-restart", unit], { timeoutMs: TIMEOUTS.systemctlChange });
}

export async function stopUnit(sys: Sys, unit: string): Promise<void> {
  await run(sys, "systemctl", ["stop", unit], { timeoutMs: TIMEOUTS.systemctlChange });
}

/**
 * Shown by status and update when an installed file differs from what this version writes (a
 * release changed the unit or the nginx site). Only setup rewrites them.
 */
export const SETUP_RERUN_HINT =
  'This version of anyone-host writes these settings differently. Run "sudo anyone-host setup" again to update them (it is safe to repeat; your site and address stay):';

/**
 * The installed watchdog units and nginx site (when `port` is known) whose text is not what this
 * version would write. Missing files are not listed: whether anything is installed is setup's and
 * status's business.
 */
export async function staleSettings(sys: Sys, port: number | null): Promise<string[]> {
  const expected: [string, string][] = [
    [PATHS.watchdogService, watchdogServiceUnit()],
    [PATHS.watchdogTimer, watchdogTimerUnit()],
  ];
  if (port !== null) expected.push([PATHS.nginxSiteAvailable, nginxSiteConfig(port)]);
  const out: string[] = [];
  for (const [path, text] of expected) {
    const installed = await readTextIfExists(sys, path);
    if (installed !== null && installed !== text) out.push(path);
  }
  return out;
}
