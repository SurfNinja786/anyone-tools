# Deploy the status page to a VPS

This guide is for a fresh Debian 12 or Ubuntu 24.04 VPS that is used only for this project. Run every command as root unless the step says otherwise. Each step says why it exists, so you can tell what is safe to skip (almost nothing).

When you are done, three things run on the server:

- **anon**, the Anyone client. It lets the checker reach `.anyone` sites, and it publishes the status page as a `.anyone` hidden service.
- **anyone-status**, the checker. Every 5 minutes it checks every site and rewrites two files: `index.html` and `status.json`.
- **nginx**, the web server. It serves those two files to the public web (with HTTPS) and to the hidden service.

## 1. Point your domain at the VPS

At your domain registrar, create an `A` record for the status domain (for example `status.example.com`) that points to the VPS's IP address. DNS can take a few minutes to update.

**Why:** step 6 asks Let's Encrypt for an HTTPS certificate, and it can only issue one once the domain reaches this server.

## 2. Install the packages

```bash
apt update && apt install -y nginx certbot python3-certbot-nginx git curl unzip wget
curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s "bun-v1.3.12"
/usr/local/bin/bun --version
```

**Why:** nginx serves the page, certbot gets the HTTPS certificate, git fetches the code, and Bun runs the checker. Installing Bun under `/usr/local` puts it at `/usr/local/bin/bun`, which is the exact path the service file uses. `bun-v1.3.12` pins the exact Bun version the code is tested with, so a new Bun release can't surprise you. The last line should print `1.3.12`.

Then install the Anyone client (`anon`) from Anyone's apt repository. These are the commands Anyone's own installer uses, except that the key goes in `/etc/apt/keyrings` instead of `/etc/apt/trusted.gpg.d`:

```bash
. /etc/os-release
mkdir -p /etc/apt/keyrings
wget -qO- https://deb.en.anyone.tech/anon.asc | tee /etc/apt/keyrings/anon.asc
echo "deb [signed-by=/etc/apt/keyrings/anon.asc] https://deb.en.anyone.tech anon-live-$VERSION_CODENAME main" | tee /etc/apt/sources.list.d/anon.list
apt-get update && apt-get install -y anon
```

**Why:** the first line loads your system's release name (for example `bookworm` or `noble`) into `$VERSION_CODENAME`, which the fourth line needs. The next three lines make a folder for the key, save Anyone's signing key there and add their package repository. apt trusts a key in `/etc/apt/keyrings` only for the source that names it (`signed-by=`); a key in `/etc/apt/trusted.gpg.d` would be trusted for every source on the server. The last line installs `anon`.

**Do NOT run Anyone's `install.sh`; it configures a relay.** That script overwrites `/etc/anon/anonrc` with a relay setup (it opens a relay port and turns off the SOCKS port the checker needs). This server must be a client only. Step 4 gives anon the right config.

**Accepting the terms:** during the install, the package may show a prompt asking you to accept the Anyone network terms. Answer yes; anon won't run without it. If you'd rather not get a prompt (for example, in a script), pre-seed the answer as Anyone's docs describe: https://docs.anyone.io/relay/installation-and-usage/update-and-accept-terms. Our config file in step 4 also contains `AgreeToTerms 1`.

Check that it installed:

```bash
anon --version
systemctl status anon@default
```

**Check the version: it must be 0.4.10.2 or newer.** `.anyone` addresses only work from anon 0.4.10 onwards; older versions (0.4.9.x) only understand the old `.anon` ending and refuse every `.anyone` site with "HostUnreachable". The apt repository should give you a current version. If `anon --version` shows 0.4.9.x, stop and check Anyone's docs or Discord before continuing.

The status should say **active (running)**. anon's real service is `anon@default`; plain `anon` is only a wrapper that always says active. So always check `anon@default` when you want to know whether anon is really working. (Restarting with `systemctl restart anon` is fine: it restarts the real service too.)

## 3. Get the code

Replace `<your repo URL>` with the real address of the anyone-tools repository (for example `https://github.com/<owner>/anyone-tools.git`). If the repository is private, the server needs permission to read it: add a read-only **deploy key** (an SSH key made on the server, added in the repository's settings) and use the `git@github.com:...` address, or use an access token. Your Git host's help pages explain both.

```bash
useradd --system --home /nonexistent --shell /usr/sbin/nologin anyone-status
git clone <your repo URL> /opt/anyone-tools
cd /opt/anyone-tools && bun install --production --frozen-lockfile
mkdir -p /var/www/anyone-status
chown anyone-status:anyone-status /var/www/anyone-status
```

**Why:**

- `useradd` creates a locked-down user that can't log in. The checker runs as this user, so a bug in it can't touch the rest of the system.
- `--frozen-lockfile` installs exactly the dependency versions recorded in the repo's `bun.lock`, and stops with an error instead of quietly picking different ones.
- `/var/www/anyone-status` is where the checker writes the page and where nginx reads it. It must exist before the service starts, because the service's sandbox only allows writing to folders that already exist.
- You don't need to create `/var/lib/anyone-status` (where the database lives). systemd creates it automatically, with the right owner, the first time the service starts (that is the `StateDirectory=` line in the service file).

## 4. Configure the Anyone client

```bash
cd /opt/anyone-tools
cp /etc/anon/anonrc /etc/anon/anonrc.bak
install -m 0644 apps/status/deploy/anonrc.client /etc/anon/anonrc
systemctl restart anon
sleep 60
systemctl status anon@default
cat /var/lib/anon/status/hostname
```

**Why:**

- The `cp` line keeps a copy of the package's original config, in case you ever need to compare or go back.
- The `install` line replaces the config with ours (`apps/status/deploy/anonrc.client`, which explains every line). It accepts the terms, opens the SOCKS port the checker uses at `127.0.0.1:9050` (only this machine may use it), explicitly turns off relaying and exiting, and creates the hidden service for the status page.
- anon needs about a minute to connect and create the hidden-service keys. `systemctl status anon@default` should say **active (running)**.

The last command prints your `.anyone` address. Save it somewhere safe. If the file doesn't exist yet, wait another minute and try again, or read anon's log: `journalctl -u anon@default` and `/var/log/anon/notices.log`.

**Check that it is a client only:**

```bash
ss -ltnp | grep anon
```

You should see anon listening on `127.0.0.1:9050` and nothing else. In particular, nothing on port `9001` (the relay port), and nothing on `0.0.0.0` or `*`. If you see 9001, the config wasn't replaced: repeat the `install` command above and restart anon.

## 5. Back up the hidden-service keys (do not skip this)

```bash
(umask 077; tar czf /root/anyone-status-hs-keys.tgz -C /var/lib/anon status)
```

`umask 077` makes the backup file readable by root only, from the moment it is created.

Copy that file off the server, to your computer or a password manager. For example, from your own computer:

```bash
scp root@<VPS IP>:/root/anyone-status-hs-keys.tgz .
chmod 600 anyone-status-hs-keys.tgz
```

If your server doesn't allow logging in as root over SSH (many providers turn it off), `scp` as root won't work. Instead, on the server, copy the file to your own user and hand it over: `install -m 600 -o <your user> /root/anyone-status-hs-keys.tgz /home/<your user>/`, then run `scp <your user>@<VPS IP>:anyone-status-hs-keys.tgz .` from your computer. Delete that extra copy from your home folder afterwards too.

Once you have checked the copy on your computer opens (`tar tzf anyone-status-hs-keys.tgz` lists `status/...` files), delete the server copy: `rm /root/anyone-status-hs-keys.tgz`. The live keys stay in `/var/lib/anon/status`; a spare copy lying around on the server only adds a second place to steal them from.

**Why:** whoever has these keys controls the `.anyone` address. **If you lose them (for example, the VPS is deleted), the address is gone forever**, and any `.anyone` name you pointed at it stops working. Keep the backup private: anyone who gets it can impersonate your status page.

To restore on a new server (after step 4): stop anon (`systemctl stop anon`), unpack the backup into anon's folder, give it back to anon's user, and start anon again:

```bash
tar xzf anyone-status-hs-keys.tgz -C /var/lib/anon
chown -R "$(stat -c %U:%G /var/lib/anon)" /var/lib/anon/status && chmod 700 /var/lib/anon/status
systemctl start anon
```

(The `chown` line copies the owner of anon's data folder, normally `debian-anon`, so it works even if your anon package uses a different user name.)

## 6. Configure nginx and TLS

First make sure the web ports are open. If your VPS provider has a firewall in its control panel, allow incoming TCP ports **80** and **443** there. If you use `ufw` on the server, run `ufw allow 80/tcp && ufw allow 443/tcp`. Port 9050 and 8090 must **not** be opened: they are for this machine only.

Replace `status.example.com` with your real domain in both commands:

```bash
cd /opt/anyone-tools
rm -f /etc/nginx/sites-enabled/default
sed "s/STATUS_DOMAIN/status.example.com/" apps/status/deploy/nginx-anyone-status.conf > /etc/nginx/sites-available/anyone-status
ln -s /etc/nginx/sites-available/anyone-status /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
certbot --nginx -d status.example.com
```

**Why:**

- Removing nginx's `default` site stops it from showing the "Welcome to nginx" page to visitors who reach the server by IP address or a wrong name.
- Our config has two parts. One listens only on `127.0.0.1:8090`, where anon delivers hidden-service visitors. The other answers your public domain. Both serve only the page and `status.json`, and return "not found" for everything else.
- `nginx -t` checks the config for mistakes before reloading, so a typo can't take nginx down.
- certbot then gets a free HTTPS certificate and adds it to the public part. It asks a few questions the first time: an **email address** (Let's Encrypt only uses it to warn you about expiring certificates), whether you **agree to their terms** (answer yes), and whether to share your email with the EFF (your choice). If it asks whether to **redirect** HTTP to HTTPS, choose redirect. Certificates renew automatically.

## 7. Settings (optional)

```bash
cd /opt/anyone-tools
cp apps/status/deploy/anyone-status.env.example /etc/anyone-status.env
```

**Why:** this file is where you change settings later, such as how often to check or how long to wait for a slow site. Every line starts commented out, which means "use the default". The defaults are right for this setup, so you can leave the file as it is. To change something, remove the `#` in front of that line, edit the value, and restart the checker (`systemctl restart anyone-status`).

## 8. Start the checker

```bash
cd /opt/anyone-tools
cp apps/status/deploy/anyone-status.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now anyone-status
journalctl -u anyone-status -f
```

**Why:** systemd starts the checker now and at every boot, restarts it if it crashes, and keeps its log. `enable --now` does both "start at boot" and "start now".

Within about 5 minutes you should see `checked N sites: M up`. Press Ctrl+C to stop watching the log. The checker keeps running.

## 9. Check that it works

- **Public page:** open `https://status.example.com`.
- **Hidden service:** with AnyoneVPN on, open `http://<your .anyone address>/`.
- **Data:** `https://status.example.com/status.json` shows the same results as JSON.

To give the hidden service a short name like `status.anyone`, follow `docs/status/name-guide.md`. For day-to-day running (logs, what the banners mean, backups, updates), see `docs/status/operations.md`.

## Updating later

```bash
cd /opt/anyone-tools && git pull && bun install --production --frozen-lockfile && systemctl restart anyone-status
```

## Privacy note

The public site and the hidden service run on the same server, so anyone who compares the two can tell where the hidden service is hosted. That is fine for a public status page, because there is nothing to hide. Do not reuse this setup for a site that needs to stay anonymous.
