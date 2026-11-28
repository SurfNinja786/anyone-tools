# anyone-host: One-Click .anyone Site Host (Design, Part 2)

Date: 2026-11-27
Status: Approved design, pending implementation plan

## Purpose

`anyone-host` puts a static website on the ANyONe network as a `.anyone` hidden
service and keeps it running.

On 2026-11-27 the network's registered name list had only 4 real sites. One of
them, the team's own June 2026 demo, was offline. Running a hidden service today
takes several manual steps: installing the client, configuring the hidden service,
configuring a web server, linking a UNS name, and keeping all of it alive. This
tool turns those steps into a single guided setup, and it watches the site after
setup.

This is Part 2 of the `anyone-tools` monorepo. It reuses `packages/hosts-list` from
Part 1 (see `2026-11-27-status-page-design.md`).

## Independence

This project is fully separate from any other project the owner runs. It has its
own domain, repository, release channel and accounts.

## Audience and platforms

- **Primary:** someone with a Linux VPS who can paste a few commands.
- **Target platforms:** Debian/Ubuntu on amd64 or arm64. This covers both VPS
  machines and home machines such as a Raspberry Pi, with one codebase.
- **Launch support:** VPS, tested on amd64 and on an arm64 VM. Raspberry Pi is
  marked "expected to work". A test on real Pi hardware is a later follow-up.

## Scope

In scope:
- Static sites only (HTML, CSS, images).
- Built-in templates.
- Guided UNS naming, with confirmation that the name went live.
- A self-healing watchdog.
- Optional ntfy alerts.
- Manual updates.
- Key backup.
- Safe uninstall.

Out of scope:
- Dynamic apps or port forwarding to user apps.
- Wallet connection, and any on-chain transaction made by the tool.
- Auto-updates.
- A hosted service that runs other people's sites.
- Email or Telegram alerts.
- Telemetry of any kind.

## Packaging

- **Binary:** a single binary built with `bun build --compile`, one per
  architecture: `anyone-host-linux-amd64` and `anyone-host-linux-arm64`. Users do
  not need Bun or Node installed.
- **Native services:** the binary installs and configures native packages and
  systemd units. Docker is not used.

## Components

```
apps/host/
├── cli.ts
├── system/
│   ├── detect.ts
│   ├── packages.ts
│   ├── anonrc.ts
│   ├── nginx.ts
│   └── systemd.ts
├── site/
│   ├── templates/      personal · blog · links
│   ├── scan.ts         risky-content scanner
│   └── publish.ts
├── name/uns.ts
├── watchdog.ts
├── alerts.ts
└── state.ts
```

- **`system/detect.ts`:** checks the OS (Debian or Ubuntu), the architecture
  (amd64 or arm64) and that the tool runs as root. If any check fails, it exits
  before changing anything.
- **`system/packages.ts`:** adds Anyone's apt repository and installs `anon` and
  `nginx`.
- **`system/anonrc.ts`:** adds this block to the anon config:
  `HiddenServiceDir /var/lib/anon/anyone-site/` and
  `HiddenServicePort 80 127.0.0.1:<port>`. It runs anon as a client only and
  never sets ORPort or exit options. If the file already has other config, it
  merges the block in and backs up the original first. Re-running setup does
  not add the block twice.
- **`system/nginx.ts`:** creates one server block bound to `127.0.0.1:<port>`
  (8091 by default, or the next free port) that serves
  `/var/www/anyone-site/current`. The block sets `server_tokens off` and
  `Referrer-Policy: no-referrer`, and writes no access log with visitor data.
  Nothing listens on a public interface.
- **`system/systemd.ts`:** installs and enables `anyone-host-watchdog.timer`,
  which runs every 10 minutes, and its matching service.
- **`site/templates`:** three small static templates. They use no external
  resources, no JavaScript and no web fonts from a CDN.
- **`site/scan.ts`:** warns before a publish if the files contain:
  - external URLs in `src`, `href`, CSS `url()` or `@import`
  - known analytics or tracker scripts
  - EXIF GPS data in JPEG or PNG images
  - `.git` directories or dotfiles

  `--force` publishes anyway.
- **`site/publish.ts`:** copies the folder into
  `/var/www/anyone-site/releases/<ts>/`, then atomically repoints the `current`
  symlink to it. It keeps the last 3 releases.
- **`name/uns.ts`:** prints instructions for Unstoppable Domains, with the record
  key `token.ANYONE.ANYONE.ANYONE.address` and the record value (the site's
  hidden-service address). It then polls the verified hosts list through
  `packages/hosts-list` every 2 minutes for up to 30 minutes. Once the name maps
  to the site's address, it prints "✓ <name> is live".
- **`watchdog.ts`:** fetches the site's own address through SOCKS
  (`127.0.0.1:9050`), reads the status line and nothing else, and records the
  result in state.
- **`alerts.ts`:** posts to an ntfy server. Alerts are off by default.
  - **Default server: `https://ntfy.sh`, sent directly over normal HTTPS.**
    Revised 2026-11-28: the Anyone network's consensus currently has no exit
    relays ("Anon can only build internal paths"), so clearnet services cannot
    be reached through it. Setup shows this warning before enabling: "ntfy.sh
    will see this server's IP address, and can see when your site goes down,
    which could let it link this server to your site. Visitors still cannot see
    your IP. To avoid this, use a ntfy server with a .anyone address." (Revised
    2026-11-28, Phase 4 review: the timing of alerts is itself a link.)
  - Every alert, the test alert included, is the same generic text: title
    "Server alert", body "Your server needs attention. Log in and check its
    status." It never names the site, the network or the software, and both
    routes send `User-Agent: ntfy`.
  - **Custom server URL** (`--server`): if its host ends in `.anyone`, the
    alert is sent through SOCKS over plain HTTP to the hidden service, so the
    IP stays hidden. Any other host is sent directly over HTTPS, with the
    same warning.
  - The topic is 24 random characters generated at opt-in.
- **`state.ts`:** stores everything in `/etc/anyone-host/config.json` (mode
  0600): the onion address, the port, the name, the alerts topic, and the last
  watchdog results.

## Commands

| Command | Behavior |
|---|---|
| `setup` | Wizard: detect → install packages → configure anon and nginx → wait for the hidden service → choose a template or folder → scan and publish → offer alerts → print the address and UNS steps. |
| `status` | Shows whether the site is up (checked through the network), the name status, the last watchdog result, and the anon and nginx service state. |
| `publish <folder>` | Scans the folder, then publishes it with an atomic swap. |
| `name <name.anyone>` | Prints the record instructions, then confirms the name on the hosts list. |
| `backup-keys <file>` | Exports the hidden-service key directory as a tar file (mode 0600), with an identity warning. |
| `alerts on\|off\|test` | Manages ntfy alerts. |
| `update` | Checks GitHub Releases, verifies `SHA256SUMS`, replaces the binary, and asks before doing so. |
| `uninstall` | Offers a key backup, removes the tool's units, configs and site files, and asks twice before deleting the keys. Leaves apt packages installed. |

## Watchdog logic

Every 10 minutes (revised 2026-11-28 after the Phase 4 review: a stuck local
anon looked exactly like a network outage, and restarts had no backoff):

1. Fetch the site through SOCKS, with a 60 s timeout and one retry. If it is up,
   record it, reset the network streak and the restart backoff, and stop.
2. If the site is down, check the local client first: anon's SOCKS port
   (127.0.0.1:9050) must accept a connection and `anon@default` must be active.
   If either fails, it is a **local-client fault**: go to step 3 and restart
   anon only.
3. Otherwise fetch the Anyone hosts list through `packages/hosts-list`. A signer
   that answers at all (any HTTP status) proves the network works. If no signer
   answers, log "network issue" and stop, with no restart and no alert, and
   count it. After 6 network issues in a row (about an hour), the next one is
   treated as a local-client fault.
4. If the network is fine, restart `anon` and `nginx` (for a local-client fault,
   `anon` only), wait 2 minutes, and check again. A restart is skipped while the
   restart backoff runs: at least 30 minutes after any restart, doubling after
   each restart that did not fix the site, at most 4 hours. It resets only once
   the site has stayed up for a whole backoff window, so a site that flaps
   (recovers after each restart, then fails again) is not restarted every run.
   A skipped restart still gets the re-check and the alert logic.
   Before each restart, the unit's config on disk is checked (revised
   2026-11-28, final review): `anon … --verify-config` before restarting
   `anon@default`, `nginx -t` before restarting nginx, as setup and uninstall
   do. A unit whose config is invalid is not restarted (a restart would stop it,
   and nginx for every site on the machine); the watchdog logs "config invalid,
   not restarting <unit>: <reason>". The other unit is still restarted. If no
   unit is restarted, the run continues like a skipped restart: no wait, the
   re-check, then the alert logic.
5. If the site is still down and alerts are on, send an ntfy alert. Send at most
   one alert per 6 hours.

A clock that steps backwards never blocks a restart or an alert. Only one watchdog
run happens at a time (a run that finds another in progress exits at once).

## Distribution

- **Releases:** GitHub Releases on the project repo, containing both binaries, a
  `SHA256SUMS` file and `SHA256SUMS.sig`, a raw 64-byte Ed25519 signature over
  SHA256SUMS made with an offline key the owner keeps (added 2026-11-28, Phase 4
  review). The public key is built into the binary (`RELEASE_PUBLIC_KEY`), and
  `update` checks the signature before it trusts any hash.
- **`install.sh`:** a short script kept readable on purpose. It detects the
  architecture, downloads the binary, verifies it against `SHA256SUMS`, installs
  it to `/usr/local/bin/anyone-host` and prints the next step. The docs also
  give a manual path (download, verify, run) for users who prefer not to pipe a
  script into bash.
- **Mirrors:** the install script and binaries are mirrored on the project's
  public domain and on a `.anyone` mirror, so users can install entirely over
  the network.

## Network contact policy

The tool only contacts:
- Anyone's apt repository (during setup)
- GitHub Releases (only during `update`)
- the ntfy server (only when alerts are on): directly over HTTPS, or over SOCKS when the server is a `.anyone` address
- the hosts-list signers and the site itself, over SOCKS

It sends no telemetry.

## Privacy model (documented, and shown during setup)

| Hosting on | Hidden from visitors | Hidden from host provider |
|---|---|---|
| VPS | Yes, the IP is not exposed | No, the provider knows the customer |
| Home / Pi | Yes, the IP is not exposed | Yes, there is no third party |

Setup shows this note: "*.anyone hides your server's location from visitors. It
doesn't hide you from your VPS provider, and it can't protect you from what you put
on the site.*"

## Failure handling

| Failure | Behavior |
|---|---|
| Unsupported OS or architecture, or not root | Exit before any change, with a clear message. |
| A setup step fails | Roll back the configs and units added in this run. Packages stay installed. Re-running setup is safe. |
| Existing anon config | Back it up, then merge in the block. Never overwrite it. |
| Port in use | Choose the next free port and record it in state. |
| Hidden service is slow to publish | Show progress and wait up to 5 minutes, then tell the user to check later with `status`. |
| Site is down but the network is up | Restart (with backoff), re-check, then send an alert (capped). |
| The local client is stuck (SOCKS refused, anon not active) | Restart anon (with backoff), re-check, then alert (capped). |
| The network is down | Log it. No restart and no alert, unless it lasts 6 runs in a row: then it is handled as a stuck local client. |
| ntfy is unreachable | Log it and retry on the next run. |
| The scan finds risky content | Warn with the list of findings and require `--force`. |
| `update` checksum or signature mismatch | Abort and keep the current binary. |
| `uninstall` | Offer a backup, then confirm twice before deleting the keys. |

## Testing

- **Unit tests (`bun test`):**
  - anonrc merge: an empty file, existing user config, a file that already
    contains the block, and a backup check
  - nginx config output: bound to localhost only, with the privacy headers
  - the content scanner: external URLs, tracker scripts, EXIF GPS fixtures and
    dotfiles
  - state file permissions
  - watchdog decisions: up, site down, network down, and the alert cap
  - release checksum verification
- **End-to-end:** on clean throwaway Ubuntu LTS and Debian stable VMs (amd64),
  run `setup`, `publish`, `status`, `name` and `uninstall`. Confirm that the real
  `.anyone` address loads through the network and that nothing listens on a
  public port. Check the last point with `ss -ltn`.
- **arm64:** run the same flow on an arm64 VM. A test on real Raspberry Pi
  hardware is a follow-up.

## Pre-release review (required before any public release)

1. A `/cso` security audit of the repository.
2. An independent second-opinion review with `/codex`.
3. Share the design and the code with the ANyONe team for feedback.

## Owner actions (not design gaps)

- Create a public GitHub repository and a release channel.
- Decide the install URL on the project's public domain.
- Optionally set up a `.anyone` mirror once Part 1's VPS exists.
