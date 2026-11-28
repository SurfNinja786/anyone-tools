# Running the status page day to day

This guide covers everything after the deploy: starting and stopping the checker, reading its log, understanding what the page says, backing up its data and updating it. Run the commands on the VPS as root.

## Start, stop and check the checker

The checker is a systemd service called `anyone-status`. systemd starts it at boot and restarts it if it crashes.

| What you want | Command |
|---|---|
| Is it running? | `systemctl status anyone-status` |
| Stop it | `systemctl stop anyone-status` |
| Start it | `systemctl start anyone-status` |
| Restart it (after changing settings or updating) | `systemctl restart anyone-status` |
| Watch the log live | `journalctl -u anyone-status -f` (Ctrl+C to stop watching) |
| Log for the last hour | `journalctl -u anyone-status --since "1 hour ago"` |
| Only warnings and errors | `journalctl -u anyone-status -p warning` |

The checker depends on the Anyone client. If anything looks wrong, check it too: `systemctl status anon@default`, `journalctl -u anon@default` and anon's own log at `/var/log/anon/notices.log` (`tail -f /var/log/anon/notices.log`). anon's real service is `anon@default`; plain `anon` is only a wrapper that always says active. Restarting with `systemctl restart anon` is fine, since it restarts the real service too.

The `-p warning` filter works because the checker marks each line's priority for the journal when it runs under systemd. If you ever read a saved copy of the log, or the filter seems to miss lines, this finds the same `WARN` and `ERROR` lines by their text:

```bash
journalctl -u anyone-status | grep -E ' (WARN|ERROR) '
```

## The Anyone client's config

anon reads `/etc/anon/anonrc`. On this server that file is a copy of `apps/status/deploy/anonrc.client` from the repo, which is a complete client-only config (comments in it explain each line). The package's original file is saved at `/etc/anon/anonrc.bak`.

- **Change the config in the repo, not only on the server**, then install it again: `install -m 0644 /opt/anyone-tools/apps/status/deploy/anonrc.client /etc/anon/anonrc && systemctl restart anon`. That way the server and the repo never drift apart.
- **Never run Anyone's `install.sh` on this server.** It overwrites `/etc/anon/anonrc` with a relay config. If that ever happens, reinstall our file with the command above.
- **Check it is still a client only:** `ss -ltnp | grep anon` should show only `127.0.0.1:9050`, and nothing on port `9001`.
- **Package upgrades:** if `apt upgrade` asks whether to keep your modified `/etc/anon/anonrc` or install the package maintainer's version, keep yours. If you're not sure what it did, compare against `apps/status/deploy/anonrc.client` with `diff`.

Stopping the checker doesn't take the page down. nginx keeps serving the last page it wrote. The "Last updated" time on the page just stops moving.

## What the page is telling you

A normal page has no banner. Otherwise you see one of these:

| State (in `status.json` as `checker_state`) | Banner on the page | What it means | What to do |
|---|---|---|---|
| `ok` | none | The checker fetched a fresh, verified hosts list and checked every site. | Nothing. |
| `stale-list` | "Couldn't fetch a fresh hosts list. Using the last verified list." | The checker couldn't get a fresh list this round, so it checked the sites from the last list that passed verification and hasn't expired. The results are still real. | Usually nothing: Anyone's signers are briefly unreachable. If it lasts for hours, look in the log for `hosts list rejected`. |
| `offline` | "Checker offline since ...". | The Anyone client on the server isn't working: its port is closed, or it is still connecting (every list fetch and every site failed). Nothing is recorded, so outages on the server don't count against the sites. | Check `systemctl status anon@default`. Restart it with `systemctl restart anon` if it is stuck. |
| `no-list` | "No verified hosts list available yet." | The checker has no usable list at all: none was ever fetched, or the last one expired, or the new one was rejected. | Normal for a few minutes after the first start. If it stays, read the log for `hosts list rejected` to see why. |

## Log lines to watch for

Every line starts with a timestamp and a level (`INFO`, `WARN` or `ERROR`).

- **`round finished in 12.3s`**: printed after every round. How long a round takes depends mostly on the down sites: each one can use up two full timeouts (2 minutes with the default `SITE_TIMEOUT_MS`), because it is retried once. If it gets close to 5 minutes (300s), the checker starts skipping its 5-minute slots; a few slow sites timing out is the usual cause. You can lower `SITE_TIMEOUT_MS` in `/etc/anyone-status.env`.
- **`round took 312.4s, longer than the 300s interval; next slot skipped`** at `WARN` level: a round ran past its 5-minute slot, so the checker waits for the next 5-minute mark and that slot gets no check. One now and then is harmless. If it shows up every round, lower `SITE_TIMEOUT_MS` in `/etc/anyone-status.env` (or raise `INTERVAL_MS`), then `systemctl restart anyone-status`.
- **`checked 11 sites: 9 up`**: the result of a normal round.
- **`hosts list rejected (signature): ...`**, and the same with `(digest)`, `(signer)` or `(bounds)`, at `ERROR` level: **the list that arrived failed its cryptographic checks. This can mean someone tampered with it.** The checker refuses it and keeps using the last good list. One-off errors can be a broken signer; if they repeat, tell Anyone's team and include the log lines. The same line can appear in a round that otherwise went fine: then one signer served a bad list, another signer's list passed, and the line names the bad signer right after the colon (`hosts list rejected (digest): <signer>.anyone: ...`). Treat it just as seriously.
  - **`(bounds)`** means the list's dates don't make sense (published in the future, valid-until before published, or a validity window over 7 days). If the message says `published is in the future`, check the server's clock first: `timedatectl status` — make sure NTP/time sync is active (`System clock synchronized: yes`). A clock that runs behind makes a genuine list look like it comes from the future.
- **`hosts list rejected (fetch): ...`** at `WARN` level: no signer could be reached. Usually temporary. **`(expired)`** and **`(parse)`** mean a list arrived but was out of date or malformed. These are also warnings, not tampering.
- **`anon SOCKS port unreachable; skipping round`**: the Anyone client isn't running or isn't listening on port 9050. Check `systemctl status anon@default`, then check `/etc/anon/anonrc` still has `SocksPort 127.0.0.1:9050` (see "The Anyone client's config" above).
- **`hosts list rejected (fetch): ... HostUnreachable`** for all three signers, within a few seconds: the anon version is too old to understand `.anyone` addresses. Check `anon --version`; it must be 0.4.10.2 or newer.
- **`list fetch and all probes failed; treating anon client as not bootstrapped`**: the client's port is open, but nothing gets through, which usually means anon is still connecting after a restart. If it lasts more than a few rounds, restart anon.
- **`stored last_good_list is corrupt (...); deleted it`**: the saved copy of the last good list was damaged and has been thrown away. The checker fetches a new one on its next round, so this fixes itself. If it keeps happening, the database file may be damaged: see "Reset the database" below.
- **`dropped malformed or duplicate entries: [...]`**: the list contained some entries that aren't valid site addresses, or a name listed more than once (the first line for a name is kept); they were skipped. Harmless.
- **`round failed: ...`**: something unexpected went wrong in one round. The checker carries on with the next round. If it repeats every round, save the log lines and report it.

## Exit codes: when the checker stops by itself

`systemctl status anyone-status` shows `status=2` or `status=1` when the checker has stopped.

**Exit code 2: configuration error.** The log says `anyone-status: invalid configuration: ...` and names the setting, for example `CONCURRENCY must be an integer between 1 and 8, got "20"`. systemd deliberately does **not** restart it, because restarting can't fix a bad setting. To fix it:

1. Open `/etc/anyone-status.env` (for example with `nano /etc/anyone-status.env`).
2. Correct or comment out (`#`) the line named in the error. Allowed ranges are written above each line.
3. Run `systemctl restart anyone-status` and check `systemctl status anyone-status`.

**Exit code 1: crash, or the database couldn't be opened.** systemd restarts it after 10 seconds. Read the log just before the exit:

- `anyone-status: cannot open database at ...`: usually a permissions problem or a full disk. Check free space with `df -h /var/lib`. Check the folder belongs to the service: `ls -ld /var/lib/anyone-status` should show `anyone-status`. If the file itself is damaged, see "Reset the database" below.
- `unhandledRejection: ...` or `uncaughtException: ...`: a bug. If it keeps restarting in a loop, save the log (`journalctl -u anyone-status --since "1 hour ago" > crash.log`) and report it.

## Back up the database

The database holds 7 days of results. It isn't precious (it rebuilds itself over a week), but a backup lets you move servers without losing the history. SQLite keeps it in up to three files, and they belong together: `status.db`, `status.db-wal` and `status.db-shm`. Copying only `status.db` while the checker runs can give you a broken or out-of-date copy, so stop it first:

```bash
systemctl stop anyone-status
tar czf /root/anyone-status-db-$(date +%F).tgz -C /var/lib/anyone-status .
systemctl start anyone-status
```

To restore, stop the checker, unpack the backup into `/var/lib/anyone-status`, run `chown -R anyone-status:anyone-status /var/lib/anyone-status`, and start it again.

The more important backup is the hidden-service keys (step 5 of `deploy-guide.md`). That one can't be rebuilt.

## Reset the database

Do this if the database is damaged, or if you want to start the history over. It deletes all recorded results.

```bash
systemctl stop anyone-status
rm -f /var/lib/anyone-status/status.db /var/lib/anyone-status/status.db-wal /var/lib/anyone-status/status.db-shm
systemctl start anyone-status
```

Delete all three files together. A leftover `-wal` file from the old database could be applied to the new one. The checker creates a fresh database on start. The page shows `no-list` until the first verified list arrives, usually on the first round.

## Update to a new version

```bash
cd /opt/anyone-tools
git pull
bun install --production --frozen-lockfile
systemctl restart anyone-status
journalctl -u anyone-status -f
```

`git pull` gets the new code, `bun install --frozen-lockfile` installs exactly the dependency versions in the repo's lockfile, and the restart loads the new code. Watch the log until you see `checked N sites` to confirm the new version works. If the update changed `apps/status/deploy/anonrc.client`, install it again as described in "The Anyone client's config". If the update changed the service file (`apps/status/deploy/anyone-status.service`), also copy it again and reload systemd before the restart:

```bash
cd /opt/anyone-tools
cp apps/status/deploy/anyone-status.service /etc/systemd/system/ && systemctl daemon-reload
```
