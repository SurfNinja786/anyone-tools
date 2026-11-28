import { posix } from "node:path";
import { PATHS, RUN_DIR } from "../paths";
import { ExecError, run, type Sys, writeFileAtomic } from "../sys";

/** The real anon daemon. Plain anon.service is a oneshot wrapper that always reports active. */
export const ANON_UNIT = "anon@default";
export const WATCHDOG_TIMER = "anyone-host-watchdog.timer";

export function watchdogServiceUnit(): string {
  return `# Managed by anyone-host.
[Unit]
Description=anyone-host watchdog: checks the .anyone site and repairs it
After=network-online.target anon@default.service nginx.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${PATHS.binary} watchdog
# Worst case: two 60 s checks, the hosts list, restarts, a 2 min wait, two more checks.
TimeoutStartSec=9min

# Runs as root because it restarts anon@default and nginx. Everything else is locked down:
# the file system is read-only except the state folder and the lock folder ${RUN_DIR}.
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=${PATHS.stateDir}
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
  await run(sys, "systemctl", ["daemon-reload"]);
  await run(sys, "systemctl", ["enable", "--now", WATCHDOG_TIMER]);
}

export async function removeWatchdog(sys: Sys): Promise<void> {
  const args = ["disable", "--now", WATCHDOG_TIMER];
  const r = await sys.exec("systemctl", args); // a non-zero exit is fine: it is already gone
  if (r.timedOut) throw new ExecError(["systemctl", ...args].join(" "), r.code, r.stderr || r.stdout, true);
  await sys.rm(PATHS.watchdogTimer);
  await sys.rm(PATHS.watchdogService);
  await run(sys, "systemctl", ["daemon-reload"]);
}

/**
 * "active", "inactive", "failed", … (systemctl exits non-zero for anything but active).
 * "unknown" when systemctl printed nothing or timed out.
 */
export async function isActive(sys: Sys, unit: string): Promise<string> {
  const r = await sys.exec("systemctl", ["is-active", unit]);
  if (r.timedOut) return "unknown";
  return r.stdout.trim().split("\n")[0] || "unknown";
}

export async function restartUnit(sys: Sys, unit: string): Promise<void> {
  await run(sys, "systemctl", ["restart", unit]);
}
