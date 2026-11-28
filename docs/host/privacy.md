# What anyone-host hides, and what it does not

Setup shows this note, and it is the short version:

> .anyone hides your server's location from visitors. It doesn't hide you from your VPS provider, and it can't protect you from what you put on the site.

| Hosting on | Hidden from visitors | Hidden from your hosting provider |
|---|---|---|
| VPS (a rented server) | Yes, the IP is not exposed | No, the provider knows its customer |
| Home / Pi | Yes, the IP is not exposed | Yes, there is no third party |

## Who sees what

- **Visitors** reach your site through the Anyone network. They see your pages, not your server's
  IP address or location.
- **Your VPS provider** knows you rent the server, and can see that it runs `anon` and uses the
  Anyone network. It cannot see who visits.
- **Your home internet provider** (when hosting at home) can see that the machine uses the Anyone
  network, but not what for.
- **Anyone's package server** sees your server's IP address during setup, when `anon` is
  downloaded, and whenever the system installs updates.
- **GitHub** sees your server's IP address only when you run `sudo anyone-host update` (or the
  install script).
- **ntfy**, only if you turn alerts on with a normal (non-`.anyone`) ntfy server, sees your
  server's IP address and when your site was down, but never its address or name. anyone-host
  shows this warning before you turn alerts on:

  > ntfy.sh will see this server's IP address, and can see when your site goes down, which could let it link this server to your site. Visitors still cannot see your IP. To avoid this, use a ntfy server with a .anyone address.

  The alert text is always the same generic "Server alert". The request calls itself "ntfy", but
  also carries the `Accept` and `Accept-Encoding` headers that Bun (the program anyone-host is
  built with) adds by itself, so a careful observer could tell it is not the real ntfy app. A ntfy
  server with a `.anyone` address avoids all of this: it never learns your IP. See
  [alerts](alerts.md).
- **The signed list of names** is fetched through the Anyone network, so its servers do not learn
  your IP address.

anyone-host sends no usage statistics ("telemetry") anywhere.

## What it cannot protect

- **Your content.** Your name in a page, a photo of your street, or a link to your normal
  website can identify you. `publish` warns about the common cases: files loaded from the normal
  internet, trackers, outside addresses in scripts, GPS data in photos, hidden files, private
  files and site keys. It cannot read your text for you.

  The scanner catches common mistakes. It is not a guarantee against a page built to hide external loads. Review pages you didn't write.

  When it says "could not check this archive for keys", it means exactly that: the archive was
  too large or too compressed to look inside safely. Check it by hand (`tar -tf file`) before
  you publish it with `--force`.
- **Other accounts on the server.** Everything you publish can be read by every local account
  on the server, because nginx must be able to read it. If other people have accounts on your
  server, they can read your site's files (they could read them on the site anyway). Never put
  anything in the site folder that should stay private, and never keep a backup of your keys
  there.
- **Your keys.** Whoever has the key folder or a backup of it can run a site at your address.
  See [keys](keys.md).
- **Your server.** Keep it updated (`sudo apt-get upgrade`), and log in with SSH keys instead of
  passwords.

## What anyone-host does to protect you

- `anon` runs as a client only. anyone-host refuses to add a site to a machine set up as a relay,
  or with settings that make hidden services non-anonymous, because either would reveal where
  the site is.
- `nginx` listens only on 127.0.0.1 (this machine), sends no version number, keeps no access
  log, writes only critical errors to its error log (ordinary errors would record which pages
  visitors asked for), and tells browsers not to pass on where visitors came from (`Referrer-Policy:
  no-referrer`).
- Setup offers to turn off nginx's default page, which would otherwise be open to the internet
  on port 80.
- The built-in designs load nothing from outside your site and contain no scripts.
- Hidden files such as `.git` are never published or served.
- Links that point outside the site folder, and files that look like site keys, are never
  published, even with `--force`.
- Releases are signed, and `update` and the install script check the signature before they trust
  a download (see [install](install.md)).
