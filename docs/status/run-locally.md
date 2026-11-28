# Run the status checker on your own computer

This guide runs the checker against the real Anyone network, on your own machine. Use it to try a change before you deploy it, or just to see what the checker does.

## 0. What you need first

- **Bun 1.3.12.** Check with `bun --version`. To install that exact version: `curl -fsSL https://bun.sh/install | bash -s "bun-v1.3.12"`.
- **Node.js with `npx`**, only to start the Anyone client below. Check with `npx --version`. Any current Node.js LTS from https://nodejs.org works.
- **The code**, with its dependencies installed:

```bash
git clone <your repo URL> ~/anyone-tools
cd ~/anyone-tools
bun install
```

If you already have the repo, run `bun install` again after each `git pull`.

## 1. Start an Anyone client

The checker cannot reach `.anyone` sites by itself. It talks to them through a local Anyone client, the same way your browser does through AnyoneVPN.

```bash
npx @anyone-protocol/anyone-client
```

Leave this terminal open. It runs as a client only. It does not run a relay.

**Confirm these two details on your first run**, since this guide hasn't been checked against every version of the client:

- **When it's ready:** we expect it to print a line containing `Bootstrapped 100%`. If the wording is different, wait until it stops printing progress.
- **Which port:** we expect it to listen on `127.0.0.1:9050`, the checker's default. If you're unsure, check from another terminal with `ss -ltn | grep 9050` (on a Mac: `lsof -iTCP:9050 -sTCP:LISTEN`). A line in the output means it is listening. If it uses a different port, pass that port to the checker with `SOCKS_PORT=<port>` (see step 4).

## 2. Run one round

Open a second terminal and run:

```bash
cd ~/anyone-tools
mkdir -p tmp
DB_PATH=./tmp/status.db OUT_DIR=./tmp/www bun apps/status/src/main.ts --once
```

- `DB_PATH` and `OUT_DIR` point the checker at a `tmp` folder in the repo. Without them it tries to write to `/var/lib/anyone-status` and `/var/www/anyone-status`, which are the server paths and usually don't exist on your computer.
- `--once` runs a single round and then exits, instead of repeating every 5 minutes.

You should see a line like `checked 11 sites: N up`, followed by `round finished in 12.3s`.

## 3. Look at the results

- **Summary data:** `cat tmp/www/status.json`
- **The page:** open `tmp/www/index.html` in your browser.

## 4. Change other settings (optional)

Every setting is an environment variable that you put in front of the command, like `DB_PATH` above. The full list, with defaults and allowed ranges, is in `apps/status/deploy/anyone-status.env.example`. Some useful ones for local testing:

| Variable | Default | Why you might change it |
|---|---|---|
| `SOCKS_PORT` | `9050` | Your Anyone client listens on a different port. |
| `SITE_TIMEOUT_MS` | `60000` | Lower it (for example `20000`) for faster test rounds. |
| `LIST_TIMEOUT_MS` | `30000` | How long to wait for the hosts list from each signer. |
| `CONCURRENCY` | `2` | Check more sites at once (up to 8). |
| `INTERVAL_MS` | `300000` | Time between rounds when not using `--once` (at least 10000). |

Example, a quicker test round:

```bash
SITE_TIMEOUT_MS=20000 CONCURRENCY=4 DB_PATH=./tmp/status.db OUT_DIR=./tmp/www bun apps/status/src/main.ts --once
```

If a value is out of range, the checker prints `invalid configuration: ...` and exits straight away with code 2. Fix the value and run it again.

## 5. Keep it running

Run the same command without `--once`. It then checks every 5 minutes, on the 5-minute mark. Press Ctrl+C to stop it.

## Stop everything

Press Ctrl+C in both terminals. To delete the local data, run `rm -rf tmp`.
