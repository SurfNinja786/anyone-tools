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
apt update && apt install -y nginx certbot python3-certbot-nginx git curl unzip
curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash
/usr/local/bin/bun --version
```

**Why:** nginx serves the page, certbot gets the HTTPS certificate, git fetches the code, and Bun runs the checker. Installing Bun under `/usr/local` puts it at `/usr/local/bin/bun`, which is the exact path the service file uses.

Then install the Anyone client (`anon`) from Anyone's own apt repository. Follow the official instructions at **https://docs.anyone.io** (look for the Linux / Debian install of the anon client). This guide doesn't copy those commands here because Anyone may change them, and an outdated copy could install the wrong thing. When it's installed, check it:

```bash
anon --version
systemctl status anon
```

You only need the client. Do not set it up as a relay: skip any steps about ORPort, exit policy or relay registration.

## 3. Get the code

```bash
useradd --system --home /nonexistent --shell /usr/sbin/nologin anyone-status
git clone <your repo URL> /opt/anyone-tools
cd /opt/anyone-tools && bun install --production
mkdir -p /var/www/anyone-status
chown anyone-status:anyone-status /var/www/anyone-status
```

**Why:**

- `useradd` creates a locked-down user that can't log in. The checker runs as this user, so a bug in it can't touch the rest of the system.
- `/var/www/anyone-status` is where the checker writes the page and where nginx reads it. It must exist before the service starts, because the service's sandbox only allows writing to folders that already exist.
- You don't need to create `/var/lib/anyone-status` (where the database lives). systemd creates it automatically, with the right owner, the first time the service starts (that is the `StateDirectory=` line in the service file).

## 4. Configure the Anyone client

```bash
cat apps/status/deploy/anonrc.snippet >> /etc/anon/anonrc
systemctl restart anon
sleep 60
cat /var/lib/anon/status/hostname
```

**Why:** the snippet turns on the local SOCKS port the checker uses (`127.0.0.1:9050`, reachable only from this machine) and creates the hidden service. anon needs about a minute to connect and create the hidden-service keys.

The last command prints your `.anyone` address. Save it somewhere safe. If the file doesn't exist yet, wait another minute and try again, or check `journalctl -u anon` for errors.

## 5. Back up the hidden-service keys (do not skip this)

```bash
tar czf /root/anyone-status-hs-keys.tgz -C /var/lib/anon status
```

Copy that file off the server, to your computer or a password manager. For example, from your own computer:

```bash
scp root@<VPS IP>:/root/anyone-status-hs-keys.tgz .
```

**Why:** whoever has these keys controls the `.anyone` address. **If you lose them (for example, the VPS is deleted), the address is gone forever**, and any `.anyone` name you pointed at it stops working. Keep the backup private: anyone who gets it can impersonate your status page.

To restore on a new server: stop anon, unpack the file into `/var/lib/anon` (`tar xzf anyone-status-hs-keys.tgz -C /var/lib/anon`), give the folder back to anon's user (check the owner of `/var/lib/anon`, then `chown -R <that user>: /var/lib/anon/status && chmod 700 /var/lib/anon/status`), and start anon again.

## 6. Configure nginx and TLS

Replace `status.example.com` with your real domain in both commands:

```bash
sed "s/STATUS_DOMAIN/status.example.com/" apps/status/deploy/nginx-anyone-status.conf > /etc/nginx/sites-available/anyone-status
ln -s /etc/nginx/sites-available/anyone-status /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
certbot --nginx -d status.example.com
```

**Why:** the config has two parts. One listens only on `127.0.0.1:8090`, where anon delivers hidden-service visitors. The other answers your public domain. Both serve only the page and `status.json`, and return "not found" for everything else. `nginx -t` checks the config for mistakes before reloading, so a typo can't take nginx down. certbot then gets a free HTTPS certificate and adds it to the public part.

## 7. Settings (optional)

```bash
cp apps/status/deploy/anyone-status.env.example /etc/anyone-status.env
```

**Why:** this file is where you change settings later, such as how often to check or how long to wait for a slow site. Every line starts commented out, which means "use the default". The defaults are right for this setup, so you can leave the file as it is. To change something, remove the `#` in front of that line, edit the value, and restart the checker (`systemctl restart anyone-status`).

## 8. Start the checker

```bash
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
cd /opt/anyone-tools && git pull && bun install --production && systemctl restart anyone-status
```

## Privacy note

The public site and the hidden service run on the same server, so anyone who compares the two can tell where the hidden service is hosted. That is fine for a public status page, because there is nothing to hide. Do not reuse this setup for a site that needs to stay anonymous.
