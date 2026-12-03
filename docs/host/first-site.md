# Put your first site online

## Before you start: use tmux over SSH

Setup takes a few minutes. If you are connected over SSH and the connection drops, setup stops
half-way. Setup itself tells you:

> Over SSH, run setup inside tmux or screen, so a dropped connection does not stop it half-way. If it is interrupted anyway, run it again: setup is safe to repeat.

`tmux` keeps a program running on the server when your connection drops. To use it:

    sudo apt-get install -y tmux
    tmux

Run setup inside it. If the connection drops, log in again and type `tmux attach` to get back.

## 1. Run setup

    sudo anyone-host setup

Setup first shows the [privacy note](privacy.md) and asks `Continue?`. Then it asks you to accept
the Anyone terms (https://www.anyone.io/terms), because `anon` cannot be installed without that.
After that it works through six numbered steps:

1. **Adding Anyone's package repository.** It downloads Anyone's signing key for their packages
   and checks it against the copy built into anyone-host, so a changed key is noticed.
2. **Installing anon and nginx.** This takes a few minutes. On a new server, automatic updates
   sometimes hold the package system for a while; setup waits up to 5 minutes for them.

   nginx comes with a "welcome" page that anyone on the internet can open on port 80. Setup asks
   `Turn off nginx's default site?`. Say yes unless you already use nginx for something else on
   this machine. Your `.anyone` site does not need it, and an open port 80 tells the world that
   this machine runs a web server.
3. **Configuring anon and nginx.** anon is set up as a **client only**: your machine never
   becomes a relay and never carries other people's traffic. A few lines marked
   `# BEGIN anyone-host` and `# END anyone-host` are added to `/etc/anon/anonrc`; everything
   else in that file stays as it was, and a copy of the original is kept. nginx is set up to
   answer **only on this machine** (127.0.0.1, port 8091 or the next free one). Nobody on the
   internet can reach it directly; only anon can.
4. **Starting anon and creating your .anyone address.** Your address looks like
   `abcd...xyz.anyone`: 56 letters and digits, then `.anyone`. It is made from a secret key that
   anon creates now. Back that key up (step 6 below).
5. **Installing the watchdog.** A small timer checks your site every 10 minutes, through the
   Anyone network like a real visitor, and repairs it if needed.
6. **Your site.** Setup waits until your site can be reached through the Anyone network (usually
   1 to 3 minutes, at most 5), then asks what to show. If this server already had an address
   (you kept your keys when you uninstalled, restored them from a backup, or ran setup before),
   setup re-uses it and says:

   > Re-using your existing address: the network may still hand out the old copy of your site's record, so it can take a few minutes; anyone-host refreshes the record while waiting.

   It then waits up to 15 minutes instead of 5, and asks anon (at most once a minute) to fetch
   your site's record again, so the old copy does not linger. Setup asks what to show next:
   - `personal`: a one-page personal site
   - `blog`: a home page and one post
   - `links`: a page of links
   - a folder you already have

   The three designs load nothing from outside your site and contain no scripts.

Last, it offers phone alerts (optional, see [alerts](alerts.md)) and prints your address.

If a step fails, setup undoes what it changed in that run, tells you why, and says
`Running setup again is safe.` The packages stay installed. See
[troubleshooting](troubleshooting.md) for what the messages mean.

To run setup without questions (in a script), use:

    sudo anyone-host setup --yes --accept-anyone-terms --template personal

`--yes` answers the other questions for you, but never accepts the terms: only
`--accept-anyone-terms` or typing `y` yourself does. In a script, alerts are not offered; turn
them on later with `sudo anyone-host alerts on`.

## 2. Look at your site

Setup prints your address, for example `http://abcd...xyz.anyone`. Open it on a device that is
connected to the Anyone network, for example a phone or computer running AnyoneVPN.

## 3. Back up your keys now

    sudo anyone-host backup-keys /root/anyone-site-keys.tar

Then copy the file off the server. [keys](keys.md) explains why and how. Do not skip this: if the
server's disk dies, the address dies with it.

## 4. Change the content

If you chose a design, its files are in `/srv/anyone-site`. Edit them, for example:

    sudo nano /srv/anyone-site/index.html

Then publish:

    sudo anyone-host publish /srv/anyone-site

You can publish any folder, not only `/srv/anyone-site`. Your folder itself is never changed:
anyone-host copies it. Each publish is a new copy, and the switch to it happens in one step, so
visitors never see a half-updated site. The last 3 copies are kept in `/var/www/anyone-site`.

Some things to know about the folder:

- **Every account on this server can read what you publish.** The copies must be readable by
  nginx, so they are readable by every local user too. Do not rely on file permissions to keep
  anything in the site folder private.
- **Never keep a backup of your keys inside the site folder.** `publish` refuses files it
  recognises as keys, but it cannot recognise every form. A key that gets published lets anyone
  take over your address.
- **Hidden files** (names that start with `.`, such as `.git` or `.env`) are never copied or
  served. `publish` still warns about them, so you know they are there.
- **Links (symlinks)** must point into their own folder or below it: no `..` and no leading
  `/`. The message is "links may not contain .. or start with /; copy the file instead". Copy
  the real file into the folder instead. This rule protects the rest of your server: a link
  that points outside the folder could publish any file on the machine.
- A folder may have at most 20,000 entries, 1 GiB in total, and 32 levels of subfolders.
- Without an `index.html` at the top, your front page shows "404 Not Found". `publish` tells you.

## 5. Warnings before publishing

`publish` checks your files before it copies them. It prints one line per finding:

    ! index.html: https://fonts.example.com/font.css (loads from outside the Anyone network)
    ! index.html: googletagmanager.com (known tracker)
    i links.html: https://example.org/ (visitors who click it leave the Anyone network)

Lines marked `!` are **warnings**: nothing is published until you fix them or add `--force`.
Lines marked `i` are **information** only.

The checker catches common mistakes. It is not a guarantee against a page built on purpose to
hide where it loads things from. Review pages you did not write yourself.

### Warnings (`!`)

| What you see after the file name | What it means | What to do |
|---|---|---|
| A web address, then "(loads from outside the Anyone network)" | The page loads a file (picture, script, style, font) from the normal internet. That site sees every visitor's request, and when it happened, and can track them. | Download the file into your folder and link to it there. |
| A tracker name, such as `googletagmanager.com` or `gtag()`, then "(known tracker)" | An analytics or advertising script that follows your visitors. | Remove the script. |
| A web address, then "(sends visitors off the Anyone network without a click)" | The page sends visitors to an outside site by itself (a `<meta http-equiv="refresh">`). | Remove the redirect, or make it a normal link. |
| A web address, then "(an outside address appears in this file; check that nothing loads from it)" | An outside address is written somewhere the checker could not classify: inside a script, in escaped text, or in plain prose. | If it is only text (for example "see https://..."), it is harmless: use `--force`. If a script loads it, remove that. |
| "more than 20000 addresses; not all were checked" | The file has too many addresses to check them all. | Check the file by hand. |
| "a tag is too long or malformed to check (N found)" | Part of the page is too long (over 16 KiB inside one tag) or too broken to read safely, so the checker cannot say what it loads. A large inline image or drawing can cause this. | Look at the file. If it is your own large image or drawing, use `--force`. |
| "has GPS location data: it can show where the photo was taken" | Phone photos often record where they were taken. Publishing one can show where you live. anyone-host checks JPEG, PNG, WebP, TIFF, HEIC, HEIF, AVIF and JPEG XL photos. | Remove the location, for example with `exiftool -gps:all= photo.jpg`, or use another photo. |
| "hidden files are never served and often hold private data (passwords, drafts)" | The folder has a hidden file or folder (its name starts with `.`). It is not published. | Move it out of the folder. |
| "a .git folder holds your whole edit history; it is never served, but keep it out of the site folder" | The folder is a git repository. Not published, but easy to publish by mistake with other tools. | Publish a copy of the files without `.git`. |
| "this file is private on disk (mode 600); publishing makes it public" | On disk, only its owner can read the file, which suggests it is private. Published, everyone can. | Make sure it is meant to be public, then `chmod o+r` it, or use `--force`. |
| "could not check this archive for keys" | A `.tar`, `.gz` or `.tgz` file (or other compressed data) that is too large or too compressed to look inside within safe limits. It might contain a backup of your keys. | Check the archive by hand (`tar -tf file`), then use `--force` if it is fine. |
| "too large to scan for external links; check it by hand" | A page, style or script over 5 MiB is not checked. | Check it by hand, then use `--force`. |
| "too large to check for location data; remove its metadata or make it smaller, then publish again" | A photo over 50 MiB is not checked for location data. | Remove its metadata (for example `exiftool -all= photo.jpg`) or save a smaller copy. If you are sure it holds no location, use `--force`. |

### Refused even with `--force`

| What you see after the file name | What it means | What to do |
|---|---|---|
| "links may not contain .. or start with /; copy the file instead (*target*); publish always refuses this" | A symlink that points outside its own folder. | Copy the real file into the folder. |
| "looks like a hidden-service key (or a backup of one): anyone who has it can take over that address; publish always refuses this" | A site key, or an archive that contains one. Publishing it gives your address away. | Move it out of the site folder, somewhere private (see [keys](keys.md)). |

### Information (`i`)

| What you see after the file name | What it means |
|---|---|
| A web address, then "(visitors who click it leave the Anyone network)" | A normal link (`<a href="https://...">`). That is fine: the page loads nothing from it, and the outside site learns about a visitor only if they click. |
| "its metadata could not be read; check it for location data" | A photo the checker could not read. Check it for location data yourself. |
| A folder, then "can be changed by other users" or "is owned by uid N" | Another account on this server could change files in this folder while anyone-host copies them. Keep the folder in a place only you (or root) can write to. |

To publish anyway, after you have checked the warnings:

    sudo anyone-host publish /srv/anyone-site --force

## 6. Check on it

    sudo anyone-host status

This checks your site through the Anyone network, like a real visitor (it can take a minute), and
shows its name, the watchdog's last check, and whether `anon`, `nginx` and the watchdog timer are
running. [troubleshooting](troubleshooting.md) explains each line.

## Next

- [Give it a short name](naming.md) such as `mysite.anyone`
- [Back up your site keys](keys.md), if you have not yet.
