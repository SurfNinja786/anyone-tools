# Something is wrong

Start here:

    sudo anyone-host status

It checks your site through the Anyone network, like a visitor would, so it can take a minute.

## Reading `status`

**`Site:`**

- `up (...)`: visitors can reach your site. Nothing to do.
- `DOWN (anon@default is not running properly: ...)`: anon on this server is stopped or stuck.
  See "anon and nginx" below.
- `could not check (the Anyone network is not reachable from this server: ...)`: your server
  cannot reach the Anyone network right now, so nobody can say whether the site works. Usually
  this is the server's internet connection or the network itself; wait and try again.
- `up (..., after refreshing its descriptor)`: the first check failed because anon on this
  server held an old copy of your site's record; anyone-host asked it to fetch a new one, and the
  second check worked. Nothing to do. See "An old copy of the site's record" below.
- `DOWN (...)`: the network works, but your site does not answer, even after asking anon to fetch
  your site's record again. Wait 10 minutes (the watchdog repairs it on its own), then see
  "Site: DOWN" below.

**`Name:`** see [naming](naming.md).

**`Watchdog:`** when the watchdog last checked, and what it found.

- `has not run yet`: normal right after setup. The first check is 5 minutes after the server
  starts, then every 10 minutes.
- `... Warning: this is more than 30 minutes old; is the watchdog timer running?`: checks are
  missing. Look at the `Services:` line, and run `systemctl status anyone-host-watchdog.timer`.
- A second line that mentions **226/NAMESPACE**: the watchdog could not start at all, so your site
  is **not being watched**. The watchdog runs in a sandbox that keeps it away from the rest of
  the system, and some container-based servers (LXC, OpenVZ: often the cheapest VPS plans) do
  not allow systemd to build that sandbox. Your site itself still works. See the details with
  `journalctl -u anyone-host-watchdog.service`. On such a server, check on the site yourself
  with `status`, or move to a VPS with full virtualisation (KVM).

**`Services:`** whether `anon@default`, `nginx` and the watchdog timer are `active`.

**"writes these settings differently"**: after an update, the watchdog's or nginx's settings
files on disk are the ones an older version wrote. Only setup rewrites them, so run
`sudo anyone-host setup` again. It is safe to repeat, and your site and address stay as they are.

## "Site: DOWN"

1. Wait 10 minutes: the watchdog checks and repairs the site on its own.
2. Read what the watchdog did:

       journalctl -u anyone-host-watchdog -n 30

   The lines you may see:

   - **"site up"**: all fine at that check.
   - **"descriptor refresh"**: the first check failed, so the watchdog asked anon to fetch your
     site's record again. **"site up after refreshing its descriptor"** means that was all it
     took: nothing was restarted. "not available" means anon's control socket was missing (anon
     stopped, or an older anon package); the watchdog then goes on as before.
   - **"network issue"**: your server could not reach the Anyone network, so it did nothing. If
     `anon@default` runs, the problem is usually the network; wait.
   - **"but the network is fine"**: your site did not answer, though the network works. The
     line ends with what the watchdog did: "restarting anon and nginx" (only the ones whose
     settings passed the check, see below), or one of the "not restarting" reasons below.
   - **"the local anon client is at fault"**: anon on this server was stopped or not accepting
     connections, so it restarts anon. The line ends the same way.
   - **"treating it as a local client fault"**: the network looked down for an hour, so it
     restarts anon in case the fault is on this server after all. The line ends the same way.
   - **"not restarting yet: the last restart was"**: it restarted recently, so it waits (30
     minutes at first, doubling up to 4 hours while restarts do not help). The line ends with how
     long ago that was and the current wait, for example "the last restart was 1 min ago (wait
     is now 30 min)". This stops a broken site from being restarted over and over. Right after
     setup this is normal: setup counts as a restart.
   - **"config invalid, not restarting"**: before restarting anon or nginx, the watchdog checks
     its settings files, and these were rejected. A restart would have stopped that program for
     good (for nginx: every site on this machine), so it left it running and did not restart it.
     The reason follows in the line. Check by hand with `sudo nginx -t`, or for anon with
     `journalctl -u anon@default -n 50`, fix the file, then wait for the next check. When no
     program could be restarted, the next line says **"not restarting: the config of"** and
     names them.
   - **"site recovered"**: it fixed itself.
   - **"still down after restarting"**: the restart did not help. Look at the anon and nginx
     logs below.
   - **"down alert sent"**, **"alert already sent at"** or **"ntfy unreachable"**: see
     [alerts](alerts.md).
   - **"another watchdog run is in progress"**: two checks overlapped; the second one stepped
     aside. Harmless.
   - **"could not save the result"**: the next check tries again. If it keeps happening, the
     settings file may be damaged (see "is not valid JSON" below).
   - **"anyone-host is not set up"**: there is no site address in the settings. Run
     `sudo anyone-host setup`.

3. Check the services:

       systemctl status anon@default nginx

   Use `anon@default`, not `anon`. Plain `anon` is a wrapper that always says "active", even when
   the real anon is stopped.

4. Logs:

       journalctl -u anon@default -n 50
       journalctl -u nginx -n 50

## An old copy of the site's record

Your site's record (its descriptor) tells visitors how to reach it. anon on your server is also
how anyone-host checks your site, and it keeps a copy of that record. When anon restarts with the
same address (setup run again, keys restored, or a watchdog restart), it can fetch the record
before the network has the new one, and keep that old copy. Every check then fails, although the
site itself is fine. On anon 0.4.10.2 this lasted half an hour and more.

So before anyone-host calls the site down, it asks anon to fetch the record again, over anon's
control socket `/run/anon/control` (the `HSFETCH` command). Setup does it while it waits (at most
once a minute), `status` once before it reports DOWN, and the watchdog once before it restarts
anything, and again after a restart. The setup line **"asked anon to fetch your site's record
again"** and the watchdog line **"descriptor refresh"** are this. If it says **"not available"**,
anon's control socket is missing: check `systemctl status anon@default`.

## Setup messages

| Message | What it means and what to do |
|---|---|
| "anyone-host needs root" | Put `sudo` in front of the command. anyone-host changes system settings, which needs administrator rights. |
| "anyone-host supports Debian and Ubuntu only" | This system is something else. Nothing was changed. |
| "supports amd64 and arm64 only" | This processor is not supported. Nothing was changed. |
| "is not supported yet" | Your Debian or Ubuntu version has no recent enough `anon` package from Anyone yet. Nothing was changed. Use Ubuntu 24.04 or Debian 12 (see [install](install.md)). |
| "is too old: .anyone addresses need anon" | An old anon is installed. Run `sudo apt-get update && sudo apt-get install anon`, then setup again. |
| "could not download Anyone's apt key" | Setup tried three times, 5 seconds apart, and the server could not reach `deb.en.anyone.tech`. Check the server's network (for example `curl -sI https://deb.en.anyone.tech`), then run setup again. Nothing was changed. |
| "Anyone's apt key does not match" | The key that signs Anyone's packages is not the one anyone-host trusts. Either Anyone changed its key, or the download was tampered with. Do not continue. Check for an anyone-host update and Anyone's announcements. |
| "the package lock is still held after" | Another program is installing packages (on a new server, usually the automatic updates). Wait 10 minutes, check with `ps aux \| grep -E 'apt\|dpkg'`, then run setup again. |
| "installing packages timed out" | apt or dpkg may still be running in the background. Wait a few minutes before you run setup again, or it will find the package system busy. |
| "could not record that you accepted the Anyone terms" | The package system was busy. Wait a few minutes, then run setup again. |
| "needs an answer: run this in a terminal" | Setup asked a question, but there is no keyboard to answer (a script, or a pipe). Run it in a terminal, or pass the flag the message names, for example `--accept-anyone-terms`. |
| "has relay settings" | This machine's `anon` is set up as a relay. A site next to a relay can be linked to the relay's public IP address, which reveals where the site is. Remove the `ORPort`, `ExitRelay`, `ExitPolicy`, `BridgeRelay` and `DirPort` lines from `/etc/anon/anonrc`, or use another machine. |
| "That makes hidden services non-anonymous" | `/etc/anon/anonrc` has `HiddenServiceNonAnonymousMode` or `HiddenServiceSingleHopMode`, which reveal the server's location. Remove those lines. |
| "anyone-host can't check included files" | `/etc/anon/anonrc` has a `%include` line, and anyone-host cannot check the other file for relay settings. Move those settings into anonrc. |
| "anyone-host can't check line continuations" | A line in anonrc ends in `\`. Join it into one line. |
| "has a quoted value anyone-host can't read" | A value in anonrc has a broken quote. Fix the quotes on the line it shows. |
| "has a damaged anyone-host block" | The `# BEGIN anyone-host` or `# END anyone-host` line in anonrc is missing or repeated. Fix it by hand; the original file is saved in `/etc/anyone-host/anonrc.bak`. |
| "your existing anonrc already has an error" | anon already rejects your config, before anyone-host changed anything. Fix it first (`journalctl -u anon@default -n 50` shows why). |
| "anon rejected the new config" | anon did not accept the changed file, so the previous one was put back. Read the message for the reason. |
| "nginx rejected the config" | Another nginx site has an error. Run `sudo nginx -t` to see it. |
| "was not written by anyone-host" | A file with anyone-host's name already exists in nginx's folders, and anyone-host did not write it. It is never overwritten. Move it away, then run setup again. |
| "exists but is not anyone-host's link" | Same, for the link in `/etc/nginx/sites-enabled/`. |
| "no free port between" | Ports 8091 and up are all taken on this machine. Free one. |
| "anon did not create" | anon did not start with your site within 2 minutes. Read `journalctl -u anon@default -n 50`. |
| "Waiting for a watchdog check in progress to finish" | A watchdog check was running. Setup (or uninstall) waits for it, up to 17 minutes, so the two never change anon at the same time. Leave it running. |
| "Not reachable yet after" | After 5 minutes: normal on a slow network, publishing a new site on the Anyone network can take a while. After 15 minutes, with "Your address was re-used": setup found your existing keys (kept by uninstall, restored from a backup, or a second run of setup), and the network can keep handing out the old copy of your site's record for a while, although setup asks anon to fetch it again as it waits. Either way, check later with `status`, which asks again too. |
| "could not ask anon to fetch your site's record again" | Setup could not reach anon's control socket (`/run/anon/control`), so it waits without refreshing your site's record. The reason follows in brackets. Usually harmless; if your site does not become reachable, see "An old copy of the site's record". |
| "is not valid JSON" | The settings file `/etc/anyone-host/config.json` is damaged. Move it away (`sudo mv /etc/anyone-host/config.json /root/`) and run `sudo anyone-host setup` again. Your address is kept: it lives in the keys, not in that file. |
| "another anyone-host command is running" | Two anyone-host commands overlapped. Try again in a moment. |

When a setup step fails, setup undoes what it changed in that run, says what it rolled back, and
ends with "Running setup again is safe." It never removes the packages or your site keys (the keys
are your address, so a re-run reuses them).

If setup was interrupted (Ctrl-C, or a dropped SSH connection), just run it again: it picks up
where it was, on the same port, without adding anything twice. Next time, run it inside `tmux`
(see [first site](first-site.md)).

## Publish messages

| Message | What it means and what to do |
|---|---|
| "Not published:" | `publish` found warnings. [first site](first-site.md) explains each one. |
| "--force cannot override this" | A link that leaves the folder, or a site key. Remove it from the folder. |
| "changed while anyone-host was reading the folder" | A file changed, or was replaced by a link, while `publish` copied it. Nothing was published. Try again when nothing else is writing to the folder. |
| "is a hard link to a file owned by another user, or is not readable by everyone; anyone-host will not publish it" | The file belongs to a different user than the site folder does, and either it is a second name (a hard link) for another file, or other users may not read it. That is how someone could slip a private system file into your site. Nothing was published. If the file is yours, copy it (`cp`) instead of linking it, and make it readable (`chmod o+r file`), or make the site folder's owner its owner. |
| "there is no index.html at the top of the folder" | Your front page will show "404 Not Found". Add an `index.html`. |
| "setup has not run yet, so nothing serves these files" | The files were copied, but there is no site yet. Run setup. |

## Backup messages

| Message | What it means and what to do |
|---|---|
| "save the backup somewhere private, not inside" | That folder is public or gets deleted by uninstall. Choose another place, such as `/root`. |
| "already exists; choose another name, or pass --force" | anyone-host never overwrites a file by accident. |
| "this folder is shared or temporary" | Move the backup somewhere you control. |
| "This file system cannot keep it private" | The disk (often a FAT USB stick) cannot restrict who reads the file. Keep the disk itself safe. |

## Update messages

| Message | What it means and what to do |
|---|---|
| "is the latest version" | Nothing to do. |
| "cannot update itself" or "has no release signing key" | This copy of anyone-host was built without release settings (a development build). Install a release (see [install](install.md)). |
| "does not verify with this build's release key" | The release's signature is wrong: the files may have been changed. Nothing was changed. Do not install that release by hand; report it. |
| "checksum mismatch for" | The download is damaged or was changed. Nothing was changed. Try again later. |

## Install script messages

| Message | What it means and what to do |
|---|---|
| "needs OpenSSL 3" | See "On Ubuntu 20.04 and Debian 11" in [install](install.md). |
| "signature on SHA256SUMS is not valid" | The release files do not match the anyone-host release key. Nothing was installed. Do not use `--skip-signature-check` to get past this. |
| "Checksum mismatch" | The download is damaged or was changed. Nothing was installed. |
| "Run this as root" | Use `sudo sh`, as in the install command. |

## Uninstall messages

| Message | What it means and what to do |
|---|---|
| "anon was not restarted" | After removing anyone-host's lines, anon still rejects what is left in `/etc/anon/anonrc` (a problem that was there before, or one added since). Your original anonrc is saved at `/var/backups/anonrc.anyone-host.bak`. See [uninstall](uninstall.md). |
| "was not written by anyone-host, so it was left alone" | A watchdog or nginx file that anyone-host did not write. It is never removed. |
| "Done, with the warning above." | Everything else was removed. Deal with the warning, then run uninstall again if you like: it is safe to repeat. |

## Check that nothing is open to the internet

    sudo ss -ltnp

You should see `anon` on `127.0.0.1:9050`, `nginx` on `127.0.0.1:8091` (or the port setup chose),
and your SSH server. `127.0.0.1` means "this machine only". Nothing from anyone-host listens on a
public address. If you kept nginx's default site, nginx also listens on port 80; turn it off with
`sudo rm /etc/nginx/sites-enabled/default && sudo systemctl reload nginx`.

## The name does not work

See [naming](naming.md). `status` shows whether the name is on Anyone's list and whether it points
to your address.
