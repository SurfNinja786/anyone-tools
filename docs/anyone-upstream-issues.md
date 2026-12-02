# Issues found in the Anyone network software

Found while building and testing anyone-tools, Nov–Dec 2026. Each entry says what we saw, how to reproduce it, and why it matters. They are ordered from most to least important for people who use Anyone.

Versions tested: anon 0.4.10.2-live (Debian/Ubuntu package from deb.en.anyone.tech), anon 0.4.9.11 (bundled in the npm client), `@anyone-protocol/anyone-client` 1.1.3.

---

## 1. The npm client can't reach `.anyone` sites

- **What:** `@anyone-protocol/anyone-client` 1.1.3 bundles anon **0.4.9.11**. That version only knows the older `.anon` address suffix. `.anyone` support starts in 0.4.10, where `HS_SERVICE_ADDR_CHECKSUM_PREFIX` became `".anyone checksum"` in `src/feature/hs/hs_common.h`.
- **Reproduce:**
  1. `npx @anyone-protocol/anyone-client -o 0 --agree`
  2. `curl --socks5-hostname 127.0.0.1:9050 http://gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone/tld/anyone`
  
  The SOCKS proxy refuses the request at once with `HostUnreachable`.
- **Impact:** anyone who uses the official npm package can't open any `.anyone` site, including Anyone's own `dns-live-*` servers.
- **Suggested fix:** bundle anon ≥ 0.4.10.2 in the npm client.

## 2. The npm client runs as a relay by default

- **What:** in the npm client's CLI (`out/process-cli.js`), `orPort` defaults to **9001**, so the generated config contains `ORPort 9001`. The `Process` class defaults to `orPort: 0`, but the CLI overrides that.
- **Reproduce:** run `npx @anyone-protocol/anyone-client` with no `-o 0`, then run `ss -ltn`. Port 9001 is listening.
- **Impact:** a user who expects a "client" ends up running a relay that carries other people's traffic. Many users would not expect or want that, and on some networks it can bring abuse complaints.
- **Suggested fix:** default the CLI to `ORPort 0` (client only), and make running a relay an explicit flag.

## 3. `anon --verify-config` crashes on an unknown option

- **What:** with an unknown option in anonrc, `--verify-config` crashes with `munmap_chunk(): invalid pointer` (exit 134, SIGABRT). It should print a normal error message.
- **Reproduce** (package 0.4.10.2-live, Ubuntu 24.04):
  ```
  echo "BogusOption 1" | sudo tee -a /etc/anon/anonrc
  sudo /usr/bin/anon --defaults-anonrc /usr/share/anon/anon-service-defaults-anonrc -f /etc/anon/anonrc --RunAsDaemon 0 --verify-config
  ```
- **Impact:**
  - A user who mistypes an option gets a crash instead of a helpful message.
  - The same check runs in the systemd unit's `ExecStartPre`, so anon just fails to start.
  - A crash in config parsing could also point to a memory-safety bug.
- **Suggested fix:** check the config-parsing error path, likely in code that differs from upstream Tor.

## 4. `install.sh` always sets up a relay, and there's no documented client-only install

- **What:** `anon-install/install.sh` adds the apt repo, then **rewrites `/etc/anon/anonrc` as a relay config** (`ORPort`, `SocksPort 0`, …).
- **Impact:** someone who only wants a client, or wants to host a `.anyone` site, has no official one-line install path. Using the script turns their machine into a relay, which is the wrong setup for hosting a hidden service, since a site on a relay can be linked to the relay's public IP.
- **Suggested fix:** document a client-only install (repo + package + a minimal client anonrc), or add a `--client` mode to the script.

## 5. A non-interactive package install fails unless the terms are pre-seeded

- **What:** the debconf question `anon/terms` defaults to **false**, and `anon.preinst` exits 1 when the terms are not accepted. With `DEBIAN_FRONTEND=noninteractive` and no pre-seed, `apt-get install anon` fails.
- **Impact:** automated installs (scripts, Ansible, cloud-init) fail with an unclear error unless the person knows to run `echo "anon anon/terms boolean true" | debconf-set-selections` first.
- **Suggested fix:** document the pre-seed step on the install page (the docs mention it, but only under relay setup), or make the error message name the fix.

## 6. The client keeps a stale hidden-service descriptor and never re-fetches it

- **What:** this is the one that hurts most in practice.
  - When a hidden service is restarted with the **same keys**, a client that looked the address up just before the new descriptor was uploaded gets the **old descriptor**, whose intro points are dead.
  - That client keeps the stale descriptor and **does not re-fetch it**, even though every connection fails. We saw 28+ minutes of continuous `Proxy connection timed out` failures.
  - Sending `HSFETCH <address>` on the control port fixed it within about 10 seconds (HTTP 200). Upstream Tor normally re-fetches the descriptor once all intro points have failed.
- **Reproduce** (0.4.10.2-live, Ubuntu 24.04, the service and client in the same anon process):
  1. Run a hidden service and confirm it is reachable.
  2. Remove it from anonrc and restart. Re-add it with the same `HiddenServiceDir` and restart again.
  3. Right away, `curl --socks5-hostname 127.0.0.1:9050 http://<addr>.anyone/` fails, and it keeps failing for 15–30+ minutes.
  4. `HSFETCH <addr>` on the control port makes it work at once.
- **Impact:**
  - Any visitor who looked a site up during a restart window is locked out for a long time.
  - Monitoring that runs on the same machine reports the site as down when it is actually up.
- **Note:** anyone-host now works around this by sending `HSFETCH` before deciding a site is down.

## 7. The live consensus has no exit relays

- **What:** a client logs `The current consensus has no exit nodes. Anon can only build internal paths, such as paths to onion services.`
- **Impact:** clients can't reach the normal internet through Anyone right now. That's fine if it's intentional, but it rules out things like sending a notification to a clearnet service through the network.
- **Question for the team:** is this intentional, or temporary?

## 8. "anyone_hosts is unsigned (legacy format)" log spam

- **What:** `journalctl -u anon@default` shows `anyone_hosts is unsigned (legacy format).` over and over (a dozen times in a short window on our test box), while `dns-live-*` serves a **signed** list.
- **Impact:** it fills the logs and hides real messages. It may also mean the client's hosts-file fetch is reading the legacy format and not checking the signature.
- **Question:** is the client meant to fetch the signed list?

## 9. Supported releases for the apt repo

- **What:** in Nov 2026, `deb.en.anyone.tech` offers 0.4.10.2 only for bullseye, bookworm, focal, jammy and noble. There is no trixie (Debian 13) and no current Ubuntu 26.04 suite, and oracular still has 0.4.9.11.
- **Impact:** users on the newest Debian or Ubuntu can't install a version that supports `.anyone`.

## 10. Minor: the apt key is trusted globally

- **What:** `install.sh` puts the repo key in `/etc/apt/trusted.gpg.d/`, which apt trusts for **every** repository. The `signed-by=` in the source line doesn't limit it there.
- **Suggested fix:** put it in `/etc/apt/keyrings/anon.asc` instead. That's the current Debian recommendation.
