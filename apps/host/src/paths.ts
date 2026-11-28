/** Every absolute path anyone-host reads or writes. */
export const PATHS = {
  stateDir: "/etc/anyone-host",
  stateFile: "/etc/anyone-host/config.json",
  /** Root-only scratch space (0700) for files that hold secrets before they reach their destination. */
  stateTmpDir: "/etc/anyone-host/tmp",
  osRelease: "/etc/os-release",
  anonBin: "/usr/bin/anon",
  anonrc: "/etc/anon/anonrc",
  anonrcBackup: "/etc/anon/anonrc.anyone-host.bak",
  anonDefaults: "/usr/share/anon/anon-service-defaults-anonrc",
  anonDataDir: "/var/lib/anon",
  hsDir: "/var/lib/anon/anyone-site",
  hsHostname: "/var/lib/anon/anyone-site/hostname",
  aptKey: "/etc/apt/trusted.gpg.d/anon.asc",
  aptSource: "/etc/apt/sources.list.d/anon.list",
  webRoot: "/var/www/anyone-site",
  releasesDir: "/var/www/anyone-site/releases",
  currentLink: "/var/www/anyone-site/current",
  siteSource: "/srv/anyone-site",
  nginxSiteAvailable: "/etc/nginx/sites-available/anyone-site",
  nginxSiteEnabled: "/etc/nginx/sites-enabled/anyone-site",
  nginxDefaultAvailable: "/etc/nginx/sites-available/default",
  nginxDefaultEnabled: "/etc/nginx/sites-enabled/default",
  watchdogService: "/etc/systemd/system/anyone-host-watchdog.service",
  watchdogTimer: "/etc/systemd/system/anyone-host-watchdog.timer",
  binary: "/usr/local/bin/anyone-host",
} as const;

/**
 * Held (sys.withLock) around every read-modify-write of the state file, so the watchdog and a
 * command never overwrite each other. Keep it short: never hold it across a prompt, a sleep or a
 * long step. In /run: root-only, and cleared at boot.
 */
export const STATE_LOCK = "/run/anyone-host.lock";

/**
 * Held only around a publish's copy and `current` swap, so two publishes (or a publish and an
 * uninstall) never interleave. Separate from STATE_LOCK so a long publish never makes the
 * watchdog's short state update wait.
 */
export const PUBLISH_LOCK = "/run/anyone-host.publish.lock";
