/** Every absolute path anyone-host reads or writes. */
export const PATHS = {
  stateDir: "/etc/anyone-host",
  stateFile: "/etc/anyone-host/config.json",
  /** Root-only scratch space (0700) for files that hold secrets before they reach their destination. */
  stateTmpDir: "/etc/anyone-host/tmp",
  osRelease: "/etc/os-release",
  anonBin: "/usr/bin/anon",
  anonrc: "/etc/anon/anonrc",
  /** The owner's anonrc before setup first changed it. Root-only (state folder is 0700), 0600. */
  anonrcBackup: "/etc/anyone-host/anonrc.bak",
  anonDefaults: "/usr/share/anon/anon-service-defaults-anonrc",
  /** Extra anon@<name> instances (anon-generator); anyone-host does not check their configs. */
  anonInstancesDir: "/etc/anon/instances",
  anonDataDir: "/var/lib/anon",
  /** anon's control socket and its auth cookie (the package defaults: ControlSocket, cookie auth). */
  anonControlSocket: "/run/anon/control",
  anonControlCookie: "/run/anon/control.authcookie",
  hsDir: "/var/lib/anon/anyone-site",
  hsHostname: "/var/lib/anon/anyone-site/hostname",
  /** Only trusted for Anyone's source (signed-by=), unlike a key in trusted.gpg.d. */
  aptKey: "/etc/apt/keyrings/anon.asc",
  /** Where older releases kept the key; setup removes it there when it is exactly Anyone's key. */
  aptKeyLegacy: "/etc/apt/trusted.gpg.d/anon.asc",
  aptSource: "/etc/apt/sources.list.d/anon.list",
  /** Pins Anyone's repository to the anon packages only. */
  aptPref: "/etc/apt/preferences.d/anon.pref",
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
 * Root-only (0700) runtime directory for the lock files; tmpfs, cleared at boot. Every lock is
 * taken through withHostLock (locks.ts), which creates it first. The watchdog unit gets it as
 * RuntimeDirectory= with RuntimeDirectoryPreserve=yes, so its sandbox can write here and systemd
 * never deletes it (and a command's live lock) when the watchdog stops.
 */
export const RUN_DIR = "/run/anyone-host";

/**
 * Held (withHostLock) around every read-modify-write of the state file, so the watchdog and a
 * command never overwrite each other. Keep it short: never hold it across a prompt, a sleep or a
 * long step.
 */
export const STATE_LOCK = "/run/anyone-host/state.lock";

/**
 * Held only around a publish's copy and `current` swap, so two publishes (or a publish and an
 * uninstall) never interleave. Separate from STATE_LOCK so a long publish never makes the
 * watchdog's short state update wait.
 */
export const PUBLISH_LOCK = "/run/anyone-host/publish.lock";

/**
 * Held by a watchdog run for its whole length (taken with timeoutMs 0: a run that finds it held
 * logs "another watchdog run is in progress" and exits 0). Setup and uninstall take it briefly so
 * they never change anon, nginx or the state under a running check.
 */
export const WATCHDOG_LOCK = "/run/anyone-host/watchdog.lock";
