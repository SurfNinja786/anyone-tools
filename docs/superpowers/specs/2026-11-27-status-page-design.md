# Anyone Network Status Page — Design (Part 1)

Date: 2026-11-27
Status: Approved design, pending implementation plan

## Purpose

A public status page for the ANyONe network's `.anyone` hidden-service sites. It
shows which registered sites are reachable right now and over the last 7 days.

The registered list comes from Anyone's `anyone-dns` service, which publishes every
`.anyone` UNS domain and its hidden-service address. On 2026-11-27 that list had 11
names, 4 of them real sites, and one of those (`vps-directory.anyone`, the team's own
June 2026 demo) was offline. Nothing today tells anyone which sites are alive. This
page fills that gap and serves as a first contribution to the network.

This is Part 1 of the `anyone-tools` monorepo. Part 2 (a one-click self-hosted
`.anyone` site host) gets its own design document and reuses `packages/hosts-list`.

## Scope

In scope:
- Fetch and cryptographically verify the signed hosts list
- Check each listed site every 5 minutes for reachability
- Store 7 days of results
- Publish one static page and one JSON file, served both as a `.anyone` hidden
  service and on a public domain

Out of scope: accounts, alerts, notifications, an API server, page content
indexing or storage, history beyond 7 days, graphs.

## Independence

This project is fully separate from any other project the owner runs. It gets its
own domain, its own VPS, its own accounts and its own repository. It shares no
infrastructure, configuration or branding with anything else.

## Audience

Everyone: the Anyone team, site owners and newcomers. The page is public and needs
no login.

## Repository layout

```
anyone-tools/
├── packages/hosts-list/     shared library (also used by Part 2)
│   ├── fetch.ts
│   ├── parse.ts
│   └── verify.ts
├── apps/status/
│   ├── checker.ts
│   ├── db.ts
│   ├── render.ts
│   └── main.ts
└── docs/
```

Runtime: Bun (TypeScript, `bun:sqlite`, `bun test`). Bun's `fetch` cannot use a
SOCKS proxy, so all network calls through the anon client use the `socks` npm package
over raw HTTP/1.1.

## Components

### packages/hosts-list

The library downloads the list and returns trusted entries. It throws a typed error
for any failure.

**fetch.ts:** `GET http://<signer>.anyone/tld/anyone` through SOCKS5 at
`127.0.0.1:9050`. It tries the three live signers in order and stops at the first
success:

```
gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone   (dns-live-1)
kjlkfrfxquevo64qv4gssl3t52tiuay2muj7u4rox4llxboj4c4ypcid.anyone   (dns-live-2)
jntoblprbfgcpldwuzobmzsdjs6mtwtr3dtn3mtgdjnk6j7x2frcabad.anyone   (dns-live-3)
```

Source: `operations/anyone-dns-live.hcl` in `anyone-protocol/anyone-dns`.

**parse.ts:** parses the document into
`{ version, published, validUntil, entries: {domain, address}[], digest, signer, signature }`.
The format is specified in `anyone-protocol/anyone-dns/docs/hosts-signing.md`:
- Header: `anyone-hosts-version 1`, `anyone-hosts-status signed`,
  `published <UTC>`, `valid-until <UTC>`
- Mapping lines `<domain> <address>`, sorted in ascending byte order
- `anyone-hosts-digest sha256 <hex>`, which is the SHA-256 of the mapping lines
  joined with LF
- `anyone-hosts-signature <signer address>`, followed by a base64 PEM-style
  signature block wrapped at 64 characters

The parser rejects any version other than `1` and any status other than `signed`.

**verify.ts:** accepts the document only if all of these hold:
1. The signer address is one of the three pinned live signers.
2. The recomputed digest of the mapping block matches `anyone-hosts-digest`.
3. The Ed25519 signature is valid. The public key is the first 32 bytes of the
   base32-decoded signer address (Tor v3 address layout: pubkey ‖ checksum ‖
   version). The address checksum and version byte are validated too. The
   signed message is `"anyone-hosts-signature" || sha256(signed region)`, where the
   signed region runs from the first byte of `anyone-hosts-version` through the LF
   that ends the `anyone-hosts-signature` line.
4. `valid-until` is in the future.
5. Every entry's address is a well-formed v3 hidden-service address. Malformed
   entries are dropped and logged, not fatal.

Ed25519 verification uses `@noble/ed25519` or an equivalent audited library.

### apps/status/checker.ts

For each verified entry, it connects through SOCKS to the site's address on port 80
and sends `GET / HTTP/1.1` with `Host: <address>`. It reads only the status line,
then closes the connection.

- Timeout: 60 s. On timeout or refusal it retries once before recording the site as
  down.
- Concurrency: at most 2 sites at once.
- Any HTTP status line counts as **up**, and the code is recorded. No response
  counts as **down**.
- Page bodies are never read or stored.

Before checking, it confirms the anon client is usable by checking that the SOCKS
port accepts connections and that the hosts-list fetch succeeds. If the client is
unusable, it records nothing for that round.

### apps/status/db.ts

SQLite at `/var/lib/anyone-status/status.db`.

```
sites(domain TEXT PK, address TEXT, first_seen INT, last_listed INT, removed INT)
checks(id INT PK, domain TEXT, at INT, up INT, ms INT NULL, http_status INT NULL)
meta(key TEXT PK, value TEXT)   -- last_good_list, offline_since, last_round_at
```

- Rows in `checks` older than 7 days are pruned after each round.
- A domain that disappears from the list is marked `removed` and keeps its history
  until that history ages out.

### apps/status/render.ts

It writes two files atomically (write to a temp file, then rename) into
`/var/www/anyone-status/`.

`status.json` contains:
- `generated_at`
- `list_published`
- `checker_state`
- `offline_since` (ISO time, or null)
- `last_round_at` (ISO time of the last round that recorded checks, or null)
- `sites[]`, each with `domain`, `address`, `up`, `last_check`, `ms`,
  `http_status`, `uptime_24h`, `uptime_7d`, `bars` (7 daily buckets) and `removed`

`index.html` is static and uses no JavaScript. It has:
- one row per site, with a status dot, domain, uptime %, last response time and
  a 7-day bar
- a header with "last updated", the list's publish time and the checker state
- a short "what is this" footer

Every value from the list is HTML-escaped.

### apps/status/main.ts

The main loop:
1. Fetch and verify the list. On failure, fall back to the last good list (see
   Failure handling).
2. Upsert the sites.
3. Check them.
4. Prune old checks.
5. Render the files.
6. Sleep until the next 5-minute mark.

It runs as a single process under systemd.

## Deployment (any Linux VPS)

```
VPS (dedicated to this project)
├── anon         systemd, Anyone apt repo; client only (no ORPort/exit config)
│   anonrc:      SocksPort 127.0.0.1:9050
│                HiddenServiceDir /var/lib/anon/status/
│                HiddenServicePort 80 127.0.0.1:8090
├── anyone-status  systemd unit running `bun apps/status/main.ts`
└── nginx        serves /var/www/anyone-status/
                 ├── 127.0.0.1:8090          → hidden service
                 └── <public domain>:443     → TLS via certbot
```

- The hidden-service key directory must be backed up. Losing it loses the
  `.anyone` address permanently.
- After the first start, the owner buys a UNS name such as `status.anyone` and
  sets its `token.ANYONE.ANYONE.ANYONE.address` record to the generated address
  from their wallet. A step-by-step guide ships in `docs/`.
- Deploy is `git pull` followed by `systemctl restart anyone-status`, with a
  written guide in `docs/`.
- Privacy note: the public site and the hidden service share a server, so the
  hidden service's location is discoverable. This is acceptable for a public
  status page and is documented. Part 2 must handle this differently.

## Failure handling

| Failure | Behavior |
|---|---|
| anon client down or not bootstrapped | Skip the round and record nothing. The page shows "checker offline since X". |
| All 3 signers unreachable | Use the last good list if it has not expired, and flag it on the page. |
| Signature, digest or signer check fails | Reject the list, keep the last good one and log an error (possible tampering). |
| List expired | Treat it like a failed fetch. |
| Site timeout or refusal | Retry once, then record the site as down. |
| Site returns any HTTP status | Record the site as up, with the status code. |
| Checker crash | systemd restarts it. Staleness is visible through "last updated". |
| SQLite write error | Log it, keep the previous page and do not crash-loop. |

## Testing

- **Unit tests (`bun test`):**
  - Parse and verify a real signed list captured on 2026-11-27 23:25:34 UTC (the
    first, complete copy; verified with a prototype during planning — digest,
    address checksum and Ed25519 signature all pass).
  - A copy with one byte changed must fail verification.
  - An expired list must fail.
  - An unpinned signer must fail.
  - Malformed addresses must be dropped.
  - Uptime math and the 7-day bucket calculation.
  - HTML escaping of hostile domain strings.
- **Integration test:** a fake SOCKS layer returns up, down, slow and timeout
  responses, and the test runs a full round through the database to the rendered
  output.
- **Manual test:** run against the live network with a local anon client. The
  expected result is that the currently listed real sites appear and
  `vps-directory.anyone` shows as down (as observed on 2026-11-27). Only after
  that does it go onto the VPS.

## Open items (owner actions, not design gaps)

- Buy a dedicated public domain.
- Choose and provision a dedicated VPS. Not needed until deployment.
- Buy a UNS `.anyone` name for the hidden service after first launch.
