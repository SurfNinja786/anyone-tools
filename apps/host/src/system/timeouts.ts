/**
 * Every exec deadline in one place. A deadline kills only the direct child (see ExecOptions), and
 * `run` turns it into an ExecError with `.timedOut`.
 */
export const TIMEOUTS = {
  /** `anon --version`: prints and exits. */
  anonVersion: 15_000,
  /** `anon … --verify-config`: parses the config and loads keys; no network. */
  verifyConfig: 60_000,
  /** `nginx -t`. */
  nginxTest: 30_000,
  /** `systemctl is-active`. */
  systemctlQuery: 15_000,
  /** `systemctl daemon-reload`, `enable`, `enable --now`, `disable --now`. */
  systemctlChange: 60_000,
  /** `systemctl reload-or-restart nginx`, and the watchdog's nginx restart. */
  nginxReload: 90_000,
  /** `systemctl restart <unit>` by default (anon@default stops gracefully, then rebuilds circuits). */
  restartUnit: 120_000,
  /**
   * apt-get waits this long for the dpkg lock (-o DPkg::Lock::Timeout). On a fresh server,
   * unattended-upgrades and apt-daily hold it for the first few minutes after boot.
   */
  aptLockWaitSec: 300,
  /**
   * The lock wait (5 min) plus 15 min of work: a slow mirror for update; for install, downloading
   * and configuring anon and nginx on a small VPS, which is normally 1-3 min. Lock wait + work
   * always fits inside the deadline.
   */
  aptUpdate: 20 * 60_000,
  aptInstall: 20 * 60_000,
  /** debconf-set-selections fails at once on a locked database; it never waits. */
  debconf: 60_000,
} as const;

/**
 * The watchdog's worst case, step by step (spec "watchdog"; per-step deadlines from Tasks 17, 19
 * and 20, which must keep these numbers or update this sum):
 *   site check, one retry          2 × 60 s  = 120 s
 *   hosts list fetch                            60 s
 *   restart anon@default                       120 s
 *   restart nginx                               90 s
 *   wait before the re-check                   120 s
 *   re-check, one retry            2 × 60 s  = 120 s
 *   alert (SOCKS, one retry)       2 × 60 s  = 120 s
 *   STATE_LOCK wait for the save                10 s
 *   total                                      760 s (12 min 40 s)
 * The unit's TimeoutStartSec is 15 min. A oneshot that is still running is not started again by
 * the timer, so a long run never overlaps the next one.
 */
export const WATCHDOG_WORST_CASE_MS = (120 + 60 + 120 + 90 + 120 + 120 + 120 + 10) * 1000;
export const WATCHDOG_TIMEOUT_START_MIN = 15;
