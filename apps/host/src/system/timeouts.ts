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
   * How long setup waits for apt's locks, which unattended-upgrades and apt-daily hold for the
   * first few minutes after boot on a fresh server. Two mechanisms share this budget:
   * - -o DPkg::Lock::Timeout makes apt-get itself wait for the dpkg locks (lock-frontend, lock).
   * - Nothing makes apt-get wait for /var/lib/apt/lists/lock (update) or /var/cache/apt/archives/lock
   *   (install downloads): pkgAcquire::GetLock fails at once. installPackages retries those every
   *   APT_LOCK_RETRY_MS until this much time has passed since the first attempt.
   */
  aptLockWaitSec: 300,
  /**
   * Per attempt: apt's own dpkg-lock wait (5 min) plus 15 min of work (a slow mirror for update;
   * for install, downloading and configuring anon and nginx on a small VPS, normally 1-3 min).
   * The lists/archives retries happen between attempts, outside this deadline, so no attempt is
   * cut short by them. Worst case overall: 5 min of retries plus one 20 min attempt.
   */
  aptUpdate: 20 * 60_000,
  aptInstall: 20 * 60_000,
  /** debconf-set-selections fails at once on a locked database; it never waits. */
  debconf: 60_000,
  /** `<new binary> --version` during update, before it replaces the old one. */
  newBinaryVersion: 30_000,
  /** `tar` of the hidden-service key folder (a few small files) for backup-keys. */
  tar: 60_000,
} as const;

/** Pause between apt-get attempts while a lists or archives lock is held. */
export const APT_LOCK_RETRY_MS = 10_000;

/**
 * The watchdog's worst case, step by step (spec "watchdog"; per-step deadlines from wire.ts,
 * watchdog.ts and alerts.ts; test/timeouts.test.ts rebuilds this sum from those constants). An exec
 * that hits its deadline gets SIGTERM, then SIGKILL 5 s later, then about 1 s more: 6 s overrun.
 *   site check, one retry              2 × 60 s  = 120 s
 *   descriptor refresh (control socket)             5 s
 *   its settle wait, then one more check  10 + 60 s =  70 s
 *   local client: SOCKS port connect                3 s
 *   local client: systemctl is-active    15 + 6 s =  21 s
 *   hosts list, 3 signers in turn      3 × 30 s  =  90 s
 *   anon --verify-config before it       60 + 6 s =  66 s
 *   restart anon@default                120 + 6 s = 126 s
 *   nginx -t before it                   30 + 6 s =  36 s
 *   restart nginx                        90 + 6 s =  96 s
 *   wait before the re-check                       120 s
 *   descriptor refresh, its settle wait   5 + 10 s =  15 s
 *   re-check, one retry                2 × 60 s  = 120 s
 *   alert (SOCKS, one retry)           2 × 60 s  = 120 s
 *   STATE_LOCK wait for the save                    10 s
 *   total                                         1018 s (16 min 58 s)
 * The unit's TimeoutStartSec is 20 min, so a slow run is never killed half-way through a save. A
 * oneshot that is still running is not started again by the timer, and WATCHDOG_LOCK stops a
 * manual run from overlapping it.
 */
export const WATCHDOG_WORST_CASE_MS = (120 + 5 + 70 + 3 + 21 + 90 + 66 + 126 + 36 + 96 + 120 + 15 + 120 + 120 + 10) * 1000;
export const WATCHDOG_TIMEOUT_START_MIN = 20;
