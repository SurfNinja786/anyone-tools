# Anyone Network Status Page: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a checker that downloads Anyone's signed `.anyone` hosts list, verifies it, checks every listed hidden service every 5 minutes, keeps 7 days of results in SQLite, and writes a static `index.html` and `status.json`.

**Architecture:** This is a Bun monorepo. `packages/hosts-list` is a shared library that handles address math, parsing, Ed25519 verification, raw HTTP over SOCKS, and fetching with fallback across signers. `apps/status` holds the database, stats, checker, renderer, and an orchestration function (`runRound`) that receives all of its I/O as dependencies, so tests can run it against fakes. `main.ts` connects the real dependencies and loops. nginx and the anon client are configured from files in `apps/status/deploy/`.

**Tech Stack:** Bun 1.3 (`bun:sqlite`, `bun test`), TypeScript (strict), `@noble/curves@1.9.7` (Ed25519), `@noble/hashes@1.8.0` (SHA-256 and SHA3-256), `socks@2.8.11` (SOCKS5 client).

**Spec:** `docs/superpowers/specs/2026-11-27-status-page-design.md`

**Facts verified before writing this plan (2026-11-27):**
- The signing format comes from `anyone-protocol/anyone-dns` `src/util/anyone-hosts-signer.ts`. The signed message is `"anyone-hosts-signature" || sha256(signedRegion)`, signed with Ed25519.
- An address checksum is `sha3_256(".anyone checksum" || pubkey || 0x03)[0:2]`. The TLD is part of the checksum string, so it is **not** Tor's `".onion checksum"`.
- A prototype verified the real list from 2026-11-27 23:25:34: the digest, the signer address checksum, and the Ed25519 signature all checked out, and a tampered copy was rejected. That list is the test fixture in Task 3.

---

## File Map

```
anyone-tools/
├── package.json                      workspaces, scripts
├── tsconfig.json                     strict TS, bun types
├── .gitignore
├── packages/hosts-list/
│   ├── package.json
│   ├── src/
│   │   ├── bytes.ts                  utf8(), concat()
│   │   ├── address.ts                base32, checksum, pubkey <-> address
│   │   ├── errors.ts                 HostsListError + codes
│   │   ├── signers.ts                LIVE_SIGNERS (pinned)
│   │   ├── parse.ts                  document text -> HostsDocument
│   │   ├── verify.ts                 HostsDocument -> VerifiedHostsList
│   │   ├── http.ts                   Dial, socksDial, httpGet, tcpReachable
│   │   ├── fetch.ts                  try signers in order, parse + verify
│   │   └── index.ts                  public exports
│   └── test/
│       ├── fixtures/hosts-2026-11-27.txt
│       ├── helpers/sign.ts           build signed docs with a test key
│       ├── address.test.ts
│       ├── parse.test.ts
│       ├── verify.test.ts
│       ├── http.test.ts
│       └── fetch.test.ts
├── apps/status/
│   ├── package.json
│   ├── src/
│   │   ├── config.ts                 env -> StatusConfig
│   │   ├── db.ts                     StatusDb (bun:sqlite)
│   │   ├── stats.ts                  computeStats (uptime, bars)
│   │   ├── checker.ts                checkSites (retry, concurrency)
│   │   ├── render.ts                 renderJson, renderHtml, writeAtomic
│   │   ├── round.ts                  runRound + buildModel
│   │   └── main.ts                   wiring + loop
│   ├── test/
│   │   ├── db.test.ts
│   │   ├── stats.test.ts
│   │   ├── checker.test.ts
│   │   ├── render.test.ts
│   │   └── round.test.ts
│   └── deploy/
│       ├── anyone-status.service
│       ├── nginx-anyone-status.conf
│       └── anonrc.snippet
└── docs/status/
    ├── run-locally.md
    ├── deploy-guide.md
    └── name-guide.md
```

---

### Task 1: Monorepo scaffold

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `packages/hosts-list/package.json`, `packages/hosts-list/src/index.ts`, `apps/status/package.json`

- [ ] **Step 1: Write the root files**

`package.json`:
```json
{
  "name": "anyone-tools",
  "private": true,
  "workspaces": ["packages/*", "apps/*"],
  "scripts": {
    "test": "bun test",
    "typecheck": "tsc --noEmit -p ."
  },
  "devDependencies": {
    "@types/bun": "1.3.12",
    "typescript": "5.9.3"
  }
}
```

`tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": ["bun"]
  },
  "include": ["packages/*/src", "packages/*/test", "apps/*/src", "apps/*/test"]
}
```

`.gitignore`:
```
node_modules/
tmp/
*.db
*.db-wal
*.db-shm
```

`packages/hosts-list/package.json`:
```json
{
  "name": "@anyone-tools/hosts-list",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "src/index.ts",
  "dependencies": {
    "@noble/curves": "1.9.7",
    "@noble/hashes": "1.8.0",
    "socks": "2.8.11"
  }
}
```

`packages/hosts-list/src/index.ts`:
```ts
export {};
```

`apps/status/package.json`:
```json
{
  "name": "@anyone-tools/status",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "dependencies": {
    "@anyone-tools/hosts-list": "workspace:*"
  }
}
```

- [ ] **Step 2: Install and typecheck**

Run: `cd ~/anyone-tools && bun install && bun run typecheck`
Expected: the install succeeds and typecheck exits 0 with no output. If `@types/bun@1.3.12` or `typescript@5.9.3` cannot be resolved, use the newest published patch version of the same minor release and record it in the commit message.

- [ ] **Step 3: Commit**

```bash
git add package.json tsconfig.json .gitignore bun.lock packages apps
git commit -m "chore: scaffold Bun monorepo"
```

---

### Task 2: Address utilities

**Files:**
- Create: `packages/hosts-list/src/bytes.ts`, `packages/hosts-list/src/address.ts`
- Test: `packages/hosts-list/test/address.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/hosts-list/test/address.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import {
  addressFromPublicKey,
  base32Decode,
  base32Encode,
  isValidAddress,
  publicKeyFromAddress,
} from "../src/address";

const LIVE1 = "gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone";
const ANONDROP = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone";

describe("address", () => {
  test("base32 round-trips", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255, 7]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
  });

  test("base32Decode rejects characters outside the alphabet", () => {
    expect(base32Decode("abc1")).toBeNull();
    expect(base32Decode("ABC")).toBeNull();
  });

  test("real addresses are valid", () => {
    expect(isValidAddress(LIVE1)).toBe(true);
    expect(isValidAddress(ANONDROP)).toBe(true);
  });

  test("publicKeyFromAddress returns 32 bytes and round-trips", () => {
    const pk = publicKeyFromAddress(LIVE1);
    expect(pk).not.toBeNull();
    expect(pk!.length).toBe(32);
    expect(addressFromPublicKey(pk!)).toBe(LIVE1);
  });

  test("a single changed character fails the checksum", () => {
    const bad = "h" + LIVE1.slice(1);
    expect(isValidAddress(bad)).toBe(false);
  });

  test("wrong length, wrong tld, empty are invalid", () => {
    expect(isValidAddress(LIVE1.slice(2))).toBe(false);
    expect(isValidAddress(LIVE1.replace(".anyone", ".onion"))).toBe(false);
    expect(isValidAddress("")).toBe(false);
  });

  test("checksum depends on tld: same key under .onion differs", () => {
    const pk = publicKeyFromAddress(LIVE1)!;
    const onion = addressFromPublicKey(pk, "onion");
    expect(onion.slice(0, 51)).toBe(LIVE1.slice(0, 51)); // first 255 bits = pubkey only
    expect(onion.slice(0, 56)).not.toBe(LIVE1.slice(0, 56)); // checksum differs
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test packages/hosts-list/test/address.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/address'`.

- [ ] **Step 3: Implement**

`packages/hosts-list/src/bytes.ts`:
```ts
const encoder = new TextEncoder();

export function utf8(s: string): Uint8Array {
  return encoder.encode(s);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
```

`packages/hosts-list/src/address.ts`:
```ts
import { sha3_256 } from "@noble/hashes/sha3";
import { concat, utf8 } from "./bytes";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const VERSION = 0x03;

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Uint8Array | null {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return null;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function checksum(publicKey: Uint8Array, tld: string): Uint8Array {
  return sha3_256(concat(utf8(`.${tld} checksum`), publicKey, Uint8Array.of(VERSION))).slice(0, 2);
}

export function addressFromPublicKey(publicKey: Uint8Array, tld = "anyone"): string {
  if (publicKey.length !== 32) throw new Error("public key must be 32 bytes");
  return `${base32Encode(concat(publicKey, checksum(publicKey, tld), Uint8Array.of(VERSION)))}.${tld}`;
}

/** Returns the Ed25519 public key encoded in a v3 address, or null if the address is malformed. */
export function publicKeyFromAddress(address: string, tld = "anyone"): Uint8Array | null {
  const suffix = `.${tld}`;
  if (!address.endsWith(suffix)) return null;
  const label = address.slice(0, -suffix.length);
  if (label.length !== 56) return null;
  const raw = base32Decode(label);
  if (!raw || raw.length !== 35 || raw[34] !== VERSION) return null;
  const publicKey = raw.slice(0, 32);
  const expected = checksum(publicKey, tld);
  if (expected[0] !== raw[32] || expected[1] !== raw[33]) return null;
  return publicKey;
}

export function isValidAddress(address: string, tld = "anyone"): boolean {
  return publicKeyFromAddress(address, tld) !== null;
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `bun test packages/hosts-list/test/address.test.ts`
Expected: 7 pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add packages/hosts-list/src/bytes.ts packages/hosts-list/src/address.ts packages/hosts-list/test/address.test.ts
git commit -m "feat(hosts-list): v3 .anyone address encode/decode with checksum"
```

---

### Task 3: Errors, signers, parser

**Files:**
- Create: `packages/hosts-list/src/errors.ts`, `packages/hosts-list/src/signers.ts`, `packages/hosts-list/src/parse.ts`, `packages/hosts-list/test/fixtures/hosts-2026-11-27.txt`
- Test: `packages/hosts-list/test/parse.test.ts`

- [ ] **Step 1: Create the fixture**

Create `packages/hosts-list/test/fixtures/hosts-2026-11-27.txt` with exactly this content. The file has a trailing LF after the END line and no CR characters.

```
anyone-hosts-version 1
anyone-hosts-status signed
published 2026-11-27 23:25:34
valid-until 2026-11-28 23:25:34

anondrop.anyone c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone
anyone-wallet-lookup.anyone jp5uojpxmuoof7g5zczrzgoda6hhthdusx74xy4ilp2fsbyb45oipyyd.anyone
dns-live-1.anyone.anyone gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone
dns-live-2.anyone.anyone kjlkfrfxquevo64qv4gssl3t52tiuay2muj7u4rox4llxboj4c4ypcid.anyone
dns-live-3.anyone.anyone jntoblprbfgcpldwuzobmzsdjs6mtwtr3dtn3mtgdjnk6j7x2frcabad.anyone
dns-stage-1.anyone.anyone hnsywhyh3zvvqzkmum7b3fxueii3bueeqjbwkfpngcqktxmubedrf5yd.anyone
dns-stage-2.anyone.anyone xxfuq2xfwq7vxgadwywmtmfzeyk5j2oxhjhbn3onaq5h7yp7e3tpmkqd.anyone
dns-stage-3.anyone.anyone xvtw2foswsovdutimyjo66zy3k26uehfcwdgrakut43cw4fto2djo2qd.anyone
operators.anyone jp5uojpxmuoof7g5zczrzgoda6hhthdusx74xy4ilp2fsbyb45oipyyd.anyone
testingfor.anyone 2ddeukfs4rfnnmzm2dvjgnqui5labcyzgxzpdyfrkfcwfyd6hgw323ad.anyone
vps-directory.anyone sovzswxhl3hfchhkle5hpr7pvv5gz5glhvgl5lnqw4vcllsfncmu7bad.anyone

anyone-hosts-digest sha256 1d96ca2cf687c827e4133dc6c6c4cc05b4aa6af6d22ed6391afadd055d13158e
anyone-hosts-signature gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone
-----BEGIN SIGNATURE-----
c80RId9wL4tV3Ksm8428/CPy/gBv/4n/FSVejlpKn3azfRD+kykl7QLBSEwEmJ2J
ekx7gXg7dDKS3OXKWsqMCA==
-----END SIGNATURE-----
```

Verify the file: `sha256sum packages/hosts-list/test/fixtures/hosts-2026-11-27.txt` prints a hash. The exact hash does not matter. What matters is that Task 4's signature test passes. If that test fails on this fixture, compare it byte for byte against the block above, checking line endings first.

- [ ] **Step 2: Write the failing test**

`packages/hosts-list/test/parse.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { parseHostsDocument } from "../src/parse";
import { HostsListError } from "../src/errors";

const fixture = await Bun.file(new URL("./fixtures/hosts-2026-11-27.txt", import.meta.url)).text();

function parseError(text: string): HostsListError {
  try {
    parseHostsDocument(text);
  } catch (e) {
    if (e instanceof HostsListError) return e;
    throw e;
  }
  throw new Error("expected parse to throw");
}

describe("parseHostsDocument", () => {
  test("parses the real fixture", () => {
    const doc = parseHostsDocument(fixture);
    expect(doc.published.toISOString()).toBe("2026-11-27T23:25:34.000Z");
    expect(doc.validUntil.toISOString()).toBe("2026-11-28T23:25:34.000Z");
    expect(doc.entries.length).toBe(11);
    expect(doc.entries[0]).toEqual({
      domain: "anondrop.anyone",
      address: "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone",
    });
    expect(doc.digestHex).toBe("1d96ca2cf687c827e4133dc6c6c4cc05b4aa6af6d22ed6391afadd055d13158e");
    expect(doc.signer).toBe("gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone");
    expect(doc.signature.length).toBe(64);
    expect(doc.signedRegion.endsWith(`anyone-hosts-signature ${doc.signer}\n`)).toBe(true);
    expect(doc.signedRegion.startsWith("anyone-hosts-version 1\n")).toBe(true);
    expect(doc.mappingBlock.split("\n").length).toBe(11);
    expect(doc.mappingBlock.endsWith("\n")).toBe(false);
  });

  test("accepts a missing trailing newline after END", () => {
    expect(parseHostsDocument(fixture.trimEnd()).entries.length).toBe(11);
  });

  test("parses an empty mapping block", () => {
    const empty = fixture.replace(/\n\n[\s\S]*?\n\nanyone-hosts-digest/, "\n\n\nanyone-hosts-digest");
    const doc = parseHostsDocument(empty);
    expect(doc.entries).toEqual([]);
    expect(doc.mappingBlock).toBe("");
  });

  test("rejects wrong version and unsigned status", () => {
    expect(parseError(fixture.replace("anyone-hosts-version 1", "anyone-hosts-version 2")).code).toBe("parse");
    expect(parseError(fixture.replace("status signed", "status unsigned")).code).toBe("parse");
  });

  test("rejects truncated signature footer", () => {
    expect(parseError(fixture.replace("-----END SIGNATURE-----", "-----END SIGNATURE----")).code).toBe("parse");
  });

  test("rejects malformed mapping line", () => {
    expect(parseError(fixture.replace("anondrop.anyone c2u", "anondrop.anyonec2u")).code).toBe("parse");
  });

  test("rejects legacy unsigned format", () => {
    expect(parseError("anondrop.anyone c2ufao.anyone\n").code).toBe("parse");
  });
});
```

- [ ] **Step 3: Run the test and confirm it fails**

Run: `bun test packages/hosts-list/test/parse.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/parse'`.

- [ ] **Step 4: Implement**

`packages/hosts-list/src/errors.ts`:
```ts
export type HostsListErrorCode = "parse" | "signer" | "digest" | "signature" | "expired" | "fetch";

export class HostsListError extends Error {
  constructor(
    public readonly code: HostsListErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HostsListError";
  }
}

/** Codes that mean the list may have been tampered with. Log these loudly. */
export const TAMPER_CODES: readonly HostsListErrorCode[] = ["signer", "digest", "signature"];
```

`packages/hosts-list/src/signers.ts`:
```ts
/**
 * Pinned live signers of the hosts list.
 * Source: anyone-protocol/anyone-dns operations/anyone-dns-live.hcl (2026-11-27).
 */
export const LIVE_SIGNERS = [
  "gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone",
  "kjlkfrfxquevo64qv4gssl3t52tiuay2muj7u4rox4llxboj4c4ypcid.anyone",
  "jntoblprbfgcpldwuzobmzsdjs6mtwtr3dtn3mtgdjnk6j7x2frcabad.anyone",
] as const;
```

`packages/hosts-list/src/parse.ts`:
```ts
import { HostsListError } from "./errors";

export interface HostEntry {
  domain: string;
  address: string;
}

export interface HostsDocument {
  published: Date;
  validUntil: Date;
  entries: HostEntry[];
  /** Mapping lines joined with LF, no trailing LF. Input to the digest. */
  mappingBlock: string;
  digestHex: string;
  signer: string;
  /** From the first byte through the LF ending the anyone-hosts-signature line. */
  signedRegion: string;
  signature: Uint8Array;
}

const TS = "(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2})";
const HEADER = new RegExp(
  `^anyone-hosts-version 1\\nanyone-hosts-status signed\\npublished ${TS}\\nvalid-until ${TS}\\n\\n`,
);
const TAIL =
  /^anyone-hosts-digest sha256 ([0-9a-f]{64})\nanyone-hosts-signature (\S+)\n-----BEGIN SIGNATURE-----\n([A-Za-z0-9+/=\n]+)-----END SIGNATURE-----\n?$/;
const MAPPING = /^(\S+) (\S+)$/;
const DIGEST_MARKER = "\nanyone-hosts-digest sha256 ";

function fail(message: string): never {
  throw new HostsListError("parse", message);
}

function parseUtc(s: string): Date {
  const d = new Date(`${s.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) fail(`bad timestamp: ${s}`);
  return d;
}

export function parseHostsDocument(text: string): HostsDocument {
  const header = HEADER.exec(text);
  if (!header) fail("missing or unsupported header");
  const bodyStart = header[0].length;

  const markerAt = text.indexOf(DIGEST_MARKER, bodyStart);
  if (markerAt < 0) fail("missing digest line");
  const body = text.slice(bodyStart, markerAt);
  if (body !== "" && !body.endsWith("\n")) fail("mapping block not LF-terminated");
  const mappingBlock = body === "" ? "" : body.slice(0, -1);

  const tail = text.slice(markerAt + 1);
  const t = TAIL.exec(tail);
  if (!t) fail("malformed digest/signature footer");
  const [, digestHex, signer, b64] = t as unknown as [string, string, string, string];

  const sigLineEnd = tail.indexOf("\n", tail.indexOf("anyone-hosts-signature ")) + 1;
  const signedRegion = text.slice(0, markerAt + 1 + sigLineEnd);

  const signature = new Uint8Array(Buffer.from(b64.replace(/\s/g, ""), "base64"));
  if (signature.length !== 64) fail(`signature must be 64 bytes, got ${signature.length}`);

  const entries: HostEntry[] = [];
  if (mappingBlock !== "") {
    for (const line of mappingBlock.split("\n")) {
      const m = MAPPING.exec(line);
      if (!m) fail(`malformed mapping line: ${line.slice(0, 120)}`);
      entries.push({ domain: m[1]!, address: m[2]! });
    }
  }

  return {
    published: parseUtc(header[1]!),
    validUntil: parseUtc(header[2]!),
    entries,
    mappingBlock,
    digestHex,
    signer,
    signedRegion,
    signature,
  };
}
```

- [ ] **Step 5: Run the test and confirm it passes**

Run: `bun test packages/hosts-list/test/parse.test.ts`
Expected: 7 pass, 0 fail.

- [ ] **Step 6: Commit**

```bash
git add packages/hosts-list/src/errors.ts packages/hosts-list/src/signers.ts packages/hosts-list/src/parse.ts packages/hosts-list/test/parse.test.ts packages/hosts-list/test/fixtures
git commit -m "feat(hosts-list): parse signed anyone-hosts documents"
```

---

### Task 4: Verifier

**Files:**
- Create: `packages/hosts-list/src/verify.ts`, `packages/hosts-list/test/helpers/sign.ts`
- Test: `packages/hosts-list/test/verify.test.ts`

- [ ] **Step 1: Write the test helper**

`packages/hosts-list/test/helpers/sign.ts` builds documents in the same way as `anyone-dns`'s `buildSignedAnyoneHostsDocument`, using a test key:
```ts
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { addressFromPublicKey } from "../../src/address";
import { concat, utf8 } from "../../src/bytes";

const fmt = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");

export function makeSignedDoc(opts: {
  mappings: string[];
  published: Date;
  validUntil: Date;
  seed?: Uint8Array;
}): { text: string; signer: string } {
  const seed = opts.seed ?? new Uint8Array(32).fill(7);
  const signer = addressFromPublicKey(ed25519.getPublicKey(seed));
  const block = [...opts.mappings].sort().join("\n");
  const region =
    `anyone-hosts-version 1\nanyone-hosts-status signed\n` +
    `published ${fmt(opts.published)}\nvalid-until ${fmt(opts.validUntil)}\n\n` +
    (block ? `${block}\n` : "") +
    `\n` +
    `anyone-hosts-digest sha256 ${bytesToHex(sha256(utf8(block)))}\n` +
    `anyone-hosts-signature ${signer}\n`;
  const sig = ed25519.sign(concat(utf8("anyone-hosts-signature"), sha256(utf8(region))), seed);
  const b64 = Buffer.from(sig).toString("base64").match(/.{1,64}/g)!.join("\n");
  return { text: `${region}-----BEGIN SIGNATURE-----\n${b64}\n-----END SIGNATURE-----\n`, signer };
}
```

- [ ] **Step 2: Write the failing test**

`packages/hosts-list/test/verify.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { parseHostsDocument } from "../src/parse";
import { verifyHostsDocument } from "../src/verify";
import { HostsListError } from "../src/errors";
import { LIVE_SIGNERS } from "../src/signers";
import { makeSignedDoc } from "./helpers/sign";

const fixture = await Bun.file(new URL("./fixtures/hosts-2026-11-27.txt", import.meta.url)).text();
const BEFORE_EXPIRY = new Date("2026-11-28T00:00:00Z");
const AFTER_EXPIRY = new Date("2026-11-29T00:00:00Z");
const VALID_ADDR = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone";

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof HostsListError) return e.code;
    throw e;
  }
  return "no-error";
}

describe("verifyHostsDocument", () => {
  test("accepts the real signed list", () => {
    const v = verifyHostsDocument(parseHostsDocument(fixture), { pinnedSigners: LIVE_SIGNERS, now: BEFORE_EXPIRY });
    expect(v.entries.length).toBe(11);
    expect(v.dropped).toEqual([]);
    expect(v.signer).toBe(LIVE_SIGNERS[0]);
  });

  test("rejects a changed mapping (digest)", () => {
    const t = fixture.replace("anondrop.anyone", "anondrap.anyone");
    expect(code(() => verifyHostsDocument(parseHostsDocument(t), { pinnedSigners: LIVE_SIGNERS, now: BEFORE_EXPIRY }))).toBe("digest");
  });

  test("rejects a changed header (signature)", () => {
    const t = fixture.replace("published 2026-11-27 23:25:34", "published 2026-11-27 23:25:35");
    expect(code(() => verifyHostsDocument(parseHostsDocument(t), { pinnedSigners: LIVE_SIGNERS, now: BEFORE_EXPIRY }))).toBe("signature");
  });

  test("rejects unpinned signer", () => {
    expect(code(() => verifyHostsDocument(parseHostsDocument(fixture), { pinnedSigners: [], now: BEFORE_EXPIRY }))).toBe("signer");
  });

  test("rejects expired list", () => {
    expect(code(() => verifyHostsDocument(parseHostsDocument(fixture), { pinnedSigners: LIVE_SIGNERS, now: AFTER_EXPIRY }))).toBe("expired");
  });

  test("drops malformed entries but keeps valid ones", () => {
    const { text, signer } = makeSignedDoc({
      mappings: [`good.anyone ${VALID_ADDR}`, "bad.anyone notanaddress.anyone", `wrongtld.com ${VALID_ADDR}`],
      published: new Date("2026-11-27T00:00:00Z"),
      validUntil: new Date("2026-11-28T00:00:00Z"),
    });
    const v = verifyHostsDocument(parseHostsDocument(text), { pinnedSigners: [signer], now: new Date("2026-11-27T12:00:00Z") });
    expect(v.entries).toEqual([{ domain: "good.anyone", address: VALID_ADDR }]);
    expect(v.dropped.map((d) => d.domain).sort()).toEqual(["bad.anyone", "wrongtld.com"]);
  });

  test("helper-signed doc with an empty list verifies", () => {
    const { text, signer } = makeSignedDoc({
      mappings: [],
      published: new Date("2026-11-27T00:00:00Z"),
      validUntil: new Date("2026-11-28T00:00:00Z"),
    });
    const v = verifyHostsDocument(parseHostsDocument(text), { pinnedSigners: [signer], now: new Date("2026-11-27T12:00:00Z") });
    expect(v.entries).toEqual([]);
  });
});
```

- [ ] **Step 3: Run the test and confirm it fails**

Run: `bun test packages/hosts-list/test/verify.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/verify'`.

- [ ] **Step 4: Implement**

`packages/hosts-list/src/verify.ts`:
```ts
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { isValidAddress, publicKeyFromAddress } from "./address";
import { concat, utf8 } from "./bytes";
import { HostsListError } from "./errors";
import type { HostEntry, HostsDocument } from "./parse";

export interface VerifiedHostsList {
  published: Date;
  validUntil: Date;
  signer: string;
  entries: HostEntry[];
  dropped: HostEntry[];
}

const SIGNATURE_PREFIX = utf8("anyone-hosts-signature");

export function verifyHostsDocument(
  doc: HostsDocument,
  opts: { pinnedSigners: readonly string[]; now: Date },
): VerifiedHostsList {
  if (!opts.pinnedSigners.includes(doc.signer)) {
    throw new HostsListError("signer", `signer not pinned: ${doc.signer}`);
  }
  const publicKey = publicKeyFromAddress(doc.signer);
  if (!publicKey) throw new HostsListError("signer", `signer address malformed: ${doc.signer}`);

  if (bytesToHex(sha256(utf8(doc.mappingBlock))) !== doc.digestHex) {
    throw new HostsListError("digest", "mapping block digest mismatch");
  }

  const message = concat(SIGNATURE_PREFIX, sha256(utf8(doc.signedRegion)));
  let ok = false;
  try {
    ok = ed25519.verify(doc.signature, message, publicKey);
  } catch {
    ok = false;
  }
  if (!ok) throw new HostsListError("signature", "Ed25519 signature invalid");

  if (doc.validUntil.getTime() <= opts.now.getTime()) {
    throw new HostsListError("expired", `list expired at ${doc.validUntil.toISOString()}`);
  }

  const entries: HostEntry[] = [];
  const dropped: HostEntry[] = [];
  for (const e of doc.entries) {
    (e.domain.endsWith(".anyone") && isValidAddress(e.address) ? entries : dropped).push(e);
  }
  return { published: doc.published, validUntil: doc.validUntil, signer: doc.signer, entries, dropped };
}
```

- [ ] **Step 5: Run the test and confirm it passes**

Run: `bun test packages/hosts-list/test/verify.test.ts`
Expected: 7 pass, 0 fail.

- [ ] **Step 6: Commit**

```bash
git add packages/hosts-list/src/verify.ts packages/hosts-list/test/verify.test.ts packages/hosts-list/test/helpers
git commit -m "feat(hosts-list): verify digest, Ed25519 signature, pinned signer, expiry"
```

---

### Task 5: HTTP over SOCKS

Bun's `fetch` cannot use a SOCKS proxy, so this task builds a minimal HTTP/1.1 GET over a socket. The socket comes from an injectable `Dial` function. In production `Dial` is `socksDial`. In tests it is a direct TCP connection to a local `node:http` server.

**Files:**
- Create: `packages/hosts-list/src/http.ts`
- Test: `packages/hosts-list/test/http.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/hosts-list/test/http.test.ts`:
```ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { decodeChunked, httpGet, tcpReachable, type Dial } from "../src/http";

let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/text") {
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "5" });
      res.end("hello");
    } else if (req.url === "/chunked") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("hel");
      res.write("lo world");
      res.end();
    } else if (req.url === "/big") {
      res.writeHead(200);
      res.end("x".repeat(50_000));
    } else if (req.url === "/hang") {
      // never respond
    } else {
      res.writeHead(404);
      res.end("nope");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

const direct: Dial = () =>
  new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });

describe("httpGet", () => {
  test("reads status and body", async () => {
    const r = await httpGet(direct, "x.anyone", "/text", { timeoutMs: 2000, readBody: true });
    expect(r.status).toBe(200);
    expect(r.body).toBe("hello");
    expect(r.ms).toBeGreaterThanOrEqual(0);
  });

  test("decodes chunked bodies", async () => {
    const r = await httpGet(direct, "x.anyone", "/chunked", { timeoutMs: 2000, readBody: true });
    expect(r.body).toBe("hello world");
  });

  test("status-only mode returns without body", async () => {
    const r = await httpGet(direct, "x.anyone", "/missing", { timeoutMs: 2000, readBody: false });
    expect(r.status).toBe(404);
    expect(r.body).toBe("");
  });

  test("times out", async () => {
    await expect(httpGet(direct, "x.anyone", "/hang", { timeoutMs: 300, readBody: false })).rejects.toThrow(/timeout/);
  });

  test("enforces max body size", async () => {
    await expect(
      httpGet(direct, "x.anyone", "/big", { timeoutMs: 2000, readBody: true, maxBodyBytes: 1000 }),
    ).rejects.toThrow(/too large/);
  });

  test("dial failure rejects", async () => {
    const failing: Dial = () => Promise.reject(new Error("socks refused"));
    await expect(httpGet(failing, "x.anyone", "/", { timeoutMs: 500, readBody: false })).rejects.toThrow(/socks refused/);
  });
});

describe("decodeChunked", () => {
  test("decodes with extensions", () => {
    expect(decodeChunked(Buffer.from("3;ext=1\r\nabc\r\n0\r\n\r\n")).toString()).toBe("abc");
  });
  test("throws on garbage", () => {
    expect(() => decodeChunked(Buffer.from("zz\r\nabc"))).toThrow();
  });
});

describe("tcpReachable", () => {
  test("true for listening port, false for closed", async () => {
    expect(await tcpReachable("127.0.0.1", port, 1000)).toBe(true);
    expect(await tcpReachable("127.0.0.1", 1, 1000)).toBe(false);
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test packages/hosts-list/test/http.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/http'`.

- [ ] **Step 3: Implement**

`packages/hosts-list/src/http.ts`:
```ts
import net, { type Socket } from "node:net";
import { SocksClient } from "socks";

export type Dial = (host: string, port: number, timeoutMs: number) => Promise<Socket>;

export interface HttpGetOptions {
  timeoutMs: number;
  /** false: resolve as soon as the status line arrives and never read the body. */
  readBody: boolean;
  maxBodyBytes?: number;
}

export interface HttpResult {
  status: number;
  body: string;
  ms: number;
}

export function socksDial(proxy: { host: string; port: number } = { host: "127.0.0.1", port: 9050 }): Dial {
  return async (host, port, timeoutMs) => {
    const { socket } = await SocksClient.createConnection({
      proxy: { host: proxy.host, port: proxy.port, type: 5 },
      command: "connect",
      destination: { host, port },
      timeout: timeoutMs,
    });
    return socket;
  };
}

export function decodeChunked(buf: Buffer): Buffer {
  const out: Buffer[] = [];
  let i = 0;
  for (;;) {
    const nl = buf.indexOf("\r\n", i);
    if (nl < 0) throw new Error("bad chunked body");
    const size = parseInt(buf.subarray(i, nl).toString("latin1").split(";")[0]!.trim(), 16);
    if (Number.isNaN(size)) throw new Error("bad chunk size");
    if (size === 0) return Buffer.concat(out);
    out.push(buf.subarray(nl + 2, nl + 2 + size));
    i = nl + 2 + size + 2;
  }
}

export async function httpGet(dial: Dial, host: string, path: string, opts: HttpGetOptions): Promise<HttpResult> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const socket = await dial(host, 80, opts.timeoutMs);
  const remaining = Math.max(1, opts.timeoutMs - elapsed());

  return new Promise<HttpResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let status: number | null = null;
    let done = false;

    const finish = (err: Error | null, result?: HttpResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(result!);
    };

    const timer = setTimeout(() => finish(new Error(`timeout after ${opts.timeoutMs}ms: ${host}`)), remaining);

    socket.on("data", (buf: Buffer) => {
      chunks.push(buf);
      size += buf.length;
      if (opts.maxBodyBytes !== undefined && size > opts.maxBodyBytes + 16_384) {
        return finish(new Error(`response too large from ${host}`));
      }
      if (status === null) {
        const all = Buffer.concat(chunks);
        const nl = all.indexOf("\r\n");
        if (nl < 0) return;
        const m = /^HTTP\/1\.[01] (\d{3})/.exec(all.subarray(0, nl).toString("latin1"));
        if (!m) return finish(new Error(`bad status line from ${host}`));
        status = Number(m[1]);
        if (!opts.readBody) return finish(null, { status, body: "", ms: elapsed() });
      }
    });

    socket.on("close", () => {
      if (done) return;
      if (status === null) return finish(new Error(`connection closed before status line: ${host}`));
      const all = Buffer.concat(chunks);
      const headerEnd = all.indexOf("\r\n\r\n");
      if (headerEnd < 0) return finish(new Error(`incomplete headers from ${host}`));
      const headers = all.subarray(0, headerEnd).toString("latin1").toLowerCase();
      let body = all.subarray(headerEnd + 4);
      try {
        if (/\r\ntransfer-encoding:\s*chunked/.test(headers)) body = decodeChunked(body);
      } catch (e) {
        return finish(e as Error);
      }
      if (opts.maxBodyBytes !== undefined && body.length > opts.maxBodyBytes) {
        return finish(new Error(`response too large from ${host}`));
      }
      finish(null, { status, body: body.toString("utf8"), ms: elapsed() });
    });

    socket.on("error", (e) => finish(e));

    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: anyone-tools\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
    );
  });
}

export function tcpReachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(port, host);
    const t = setTimeout(() => {
      s.destroy();
      resolve(false);
    }, timeoutMs);
    s.once("connect", () => {
      clearTimeout(t);
      s.destroy();
      resolve(true);
    });
    s.once("error", () => {
      clearTimeout(t);
      resolve(false);
    });
  });
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `bun test packages/hosts-list/test/http.test.ts`
Expected: 9 pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add packages/hosts-list/src/http.ts packages/hosts-list/test/http.test.ts
git commit -m "feat(hosts-list): minimal HTTP/1.1 GET over injectable SOCKS dial"
```

---

### Task 6: Fetch with signer fallback, plus exports

**Files:**
- Create: `packages/hosts-list/src/fetch.ts`
- Modify: `packages/hosts-list/src/index.ts`
- Test: `packages/hosts-list/test/fetch.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/hosts-list/test/fetch.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { fetchVerifiedHostsList } from "../src/fetch";
import { HostsListError } from "../src/errors";
import { makeSignedDoc } from "./helpers/sign";

const now = () => new Date("2026-11-27T12:00:00Z");
const doc = makeSignedDoc({
  mappings: ["good.anyone c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone"],
  published: new Date("2026-11-27T00:00:00Z"),
  validUntil: new Date("2026-11-28T00:00:00Z"),
});
const SIGNERS = ["a.anyone", "b.anyone", doc.signer];

describe("fetchVerifiedHostsList", () => {
  test("falls through unreachable signers to a working one", async () => {
    const calls: string[] = [];
    const get = async (host: string, path: string) => {
      calls.push(`${host}${path}`);
      if (host !== doc.signer) throw new Error("unreachable");
      return { status: 200, body: doc.text, ms: 5 };
    };
    const v = await fetchVerifiedHostsList({ get, now }, SIGNERS);
    expect(v.entries.length).toBe(1);
    expect(calls).toEqual(["a.anyone/tld/anyone", "b.anyone/tld/anyone", `${doc.signer}/tld/anyone`]);
  });

  test("non-200 counts as failure", async () => {
    const get = async () => ({ status: 503, body: "", ms: 1 });
    const err = await fetchVerifiedHostsList({ get, now }, SIGNERS).catch((e) => e);
    expect(err).toBeInstanceOf(HostsListError);
    expect(err.code).toBe("fetch");
  });

  test("surfaces tamper code when every signer serves a bad document", async () => {
    const tampered = doc.text.replace("good.anyone", "evil.anyone");
    const get = async () => ({ status: 200, body: tampered, ms: 1 });
    const err = await fetchVerifiedHostsList({ get, now }, [doc.signer]).catch((e) => e);
    expect(err.code).toBe("digest");
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test packages/hosts-list/test/fetch.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/fetch'`.

- [ ] **Step 3: Implement**

`packages/hosts-list/src/fetch.ts`:
```ts
import { HostsListError } from "./errors";
import type { HttpResult } from "./http";
import { parseHostsDocument } from "./parse";
import { LIVE_SIGNERS } from "./signers";
import { verifyHostsDocument, type VerifiedHostsList } from "./verify";

export interface FetchDeps {
  get: (host: string, path: string) => Promise<HttpResult>;
  now: () => Date;
}

/** Tries each signer in order. Throws HostsListError with the most serious code seen. */
export async function fetchVerifiedHostsList(
  deps: FetchDeps,
  signers: readonly string[] = LIVE_SIGNERS,
): Promise<VerifiedHostsList> {
  const failures: string[] = [];
  let verifyError: HostsListError | null = null;
  for (const signer of signers) {
    try {
      const r = await deps.get(signer, "/tld/anyone");
      if (r.status !== 200) throw new HostsListError("fetch", `HTTP ${r.status}`);
      return verifyHostsDocument(parseHostsDocument(r.body), { pinnedSigners: signers, now: deps.now() });
    } catch (e) {
      const err = e instanceof HostsListError ? e : new HostsListError("fetch", (e as Error).message);
      if (err.code !== "fetch") verifyError = err;
      failures.push(`${signer}: ${err.code}: ${err.message}`);
    }
  }
  throw new HostsListError(verifyError?.code ?? "fetch", failures.join("; "));
}
```

`packages/hosts-list/src/index.ts` (replace contents):
```ts
export { addressFromPublicKey, isValidAddress, publicKeyFromAddress } from "./address";
export { HostsListError, TAMPER_CODES, type HostsListErrorCode } from "./errors";
export { fetchVerifiedHostsList, type FetchDeps } from "./fetch";
export { httpGet, socksDial, tcpReachable, type Dial, type HttpGetOptions, type HttpResult } from "./http";
export { parseHostsDocument, type HostEntry, type HostsDocument } from "./parse";
export { LIVE_SIGNERS } from "./signers";
export { verifyHostsDocument, type VerifiedHostsList } from "./verify";
```

- [ ] **Step 4: Run all hosts-list tests and the typecheck**

Run: `bun test packages/hosts-list && bun run typecheck`
Expected: all tests pass (33), and typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add packages/hosts-list/src/fetch.ts packages/hosts-list/src/index.ts packages/hosts-list/test/fetch.test.ts
git commit -m "feat(hosts-list): fetch with signer fallback; public exports"
```

---

### Task 7: Status database

**Files:**
- Create: `apps/status/src/db.ts`
- Test: `apps/status/test/db.test.ts`

- [ ] **Step 1: Write the failing test**

`apps/status/test/db.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { StatusDb } from "../src/db";

const A = { domain: "a.anyone", address: "aaa.anyone" };
const B = { domain: "b.anyone", address: "bbb.anyone" };

describe("StatusDb", () => {
  test("syncSites inserts, updates, and marks removed", () => {
    const db = new StatusDb(":memory:");
    db.syncSites([A, B], 1000);
    db.syncSites([{ ...A, address: "aaa2.anyone" }], 2000);
    const sites = db.sites();
    expect(sites).toEqual([
      { domain: "a.anyone", address: "aaa2.anyone", firstSeen: 1000, lastListed: 2000, removed: false },
      { domain: "b.anyone", address: "bbb.anyone", firstSeen: 1000, lastListed: 1000, removed: true },
    ]);
    db.syncSites([A, B], 3000);
    expect(db.sites().find((s) => s.domain === "b.anyone")!.removed).toBe(false);
  });

  test("insertChecks, checksSince, prune", () => {
    const db = new StatusDb(":memory:");
    db.insertChecks([
      { domain: "a.anyone", at: 100, up: true, ms: 50, httpStatus: 200 },
      { domain: "a.anyone", at: 200, up: false, ms: null, httpStatus: null },
    ]);
    expect(db.checksSince(150)).toEqual([{ domain: "a.anyone", at: 200, up: false, ms: null, httpStatus: null }]);
    db.prune(150);
    expect(db.checksSince(0).length).toBe(1);
  });

  test("meta get/set", () => {
    const db = new StatusDb(":memory:");
    expect(db.getMeta("x")).toBeNull();
    db.setMeta("x", "1");
    db.setMeta("x", "2");
    expect(db.getMeta("x")).toBe("2");
    db.deleteMeta("x");
    expect(db.getMeta("x")).toBeNull();
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test apps/status/test/db.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/db'`.

- [ ] **Step 3: Implement**

`apps/status/src/db.ts`:
```ts
import { Database } from "bun:sqlite";
import type { HostEntry } from "@anyone-tools/hosts-list";

export interface SiteRow {
  domain: string;
  address: string;
  firstSeen: number;
  lastListed: number;
  removed: boolean;
}

export interface CheckRow {
  domain: string;
  at: number;
  up: boolean;
  ms: number | null;
  httpStatus: number | null;
}

export class StatusDb {
  private db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sites (
        domain TEXT PRIMARY KEY, address TEXT NOT NULL,
        first_seen INTEGER NOT NULL, last_listed INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT NOT NULL, at INTEGER NOT NULL,
        up INTEGER NOT NULL, ms INTEGER, http_status INTEGER
      );
      CREATE INDEX IF NOT EXISTS checks_at ON checks(at);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  syncSites(entries: HostEntry[], at: number): void {
    const upsert = this.db.prepare(
      `INSERT INTO sites (domain, address, first_seen, last_listed, removed) VALUES (?1, ?2, ?3, ?3, 0)
       ON CONFLICT(domain) DO UPDATE SET address = ?2, last_listed = ?3, removed = 0`,
    );
    const markRemoved = this.db.prepare("UPDATE sites SET removed = 1 WHERE last_listed < ?1");
    this.db.transaction(() => {
      for (const e of entries) upsert.run(e.domain, e.address, at);
      markRemoved.run(at);
    })();
  }

  sites(): SiteRow[] {
    return this.db
      .query<{ domain: string; address: string; first_seen: number; last_listed: number; removed: number }, []>(
        "SELECT * FROM sites ORDER BY domain",
      )
      .all()
      .map((r) => ({
        domain: r.domain,
        address: r.address,
        firstSeen: r.first_seen,
        lastListed: r.last_listed,
        removed: r.removed === 1,
      }));
  }

  insertChecks(rows: CheckRow[]): void {
    const ins = this.db.prepare("INSERT INTO checks (domain, at, up, ms, http_status) VALUES (?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      for (const r of rows) ins.run(r.domain, r.at, r.up ? 1 : 0, r.ms, r.httpStatus);
    })();
  }

  checksSince(since: number): CheckRow[] {
    return this.db
      .query<{ domain: string; at: number; up: number; ms: number | null; http_status: number | null }, [number]>(
        "SELECT domain, at, up, ms, http_status FROM checks WHERE at >= ? ORDER BY at",
      )
      .all(since)
      .map((r) => ({ domain: r.domain, at: r.at, up: r.up === 1, ms: r.ms, httpStatus: r.http_status }));
  }

  prune(before: number): void {
    this.db.prepare("DELETE FROM checks WHERE at < ?").run(before);
  }

  getMeta(key: string): string | null {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key);
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2").run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }

  close(): void {
    this.db.close();
  }
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `bun test apps/status/test/db.test.ts`
Expected: 3 pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add apps/status/src/db.ts apps/status/test/db.test.ts
git commit -m "feat(status): SQLite store for sites, checks, meta"
```

---

### Task 8: Stats

**Files:**
- Create: `apps/status/src/stats.ts`
- Test: `apps/status/test/stats.test.ts`

- [ ] **Step 1: Write the failing test**

`apps/status/test/stats.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { computeStats, DAY_MS } from "../src/stats";
import type { CheckRow } from "../src/db";

const NOW = 10 * DAY_MS;
const c = (at: number, up: boolean, ms: number | null = up ? 100 : null): CheckRow => ({
  domain: "a.anyone",
  at,
  up,
  ms,
  httpStatus: up ? 200 : null,
});

describe("computeStats", () => {
  test("no checks → all null, 7 null bars", () => {
    const s = computeStats([], NOW);
    expect(s).toEqual({ up: null, lastCheck: null, ms: null, httpStatus: null, uptime24h: null, uptime7d: null, bars: [null, null, null, null, null, null, null] });
  });

  test("latest check wins for current state", () => {
    const s = computeStats([c(NOW - 2000, true), c(NOW - 1000, false)], NOW);
    expect(s.up).toBe(false);
    expect(s.lastCheck).toBe(NOW - 1000);
    expect(s.ms).toBeNull();
  });

  test("uptime 24h vs 7d", () => {
    const checks = [
      c(NOW - 3 * DAY_MS, false),
      c(NOW - 3 * DAY_MS + 1, false),
      c(NOW - 1000, true),
      c(NOW - 500, true),
    ];
    const s = computeStats(checks, NOW);
    expect(s.uptime24h).toBe(1);
    expect(s.uptime7d).toBe(0.5);
  });

  test("bars bucket by day, oldest first, today last", () => {
    const s = computeStats([c(NOW - 100, true), c(NOW - 6 * DAY_MS - 100, false), c(NOW - 6 * DAY_MS - 50, true)], NOW);
    expect(s.bars).toEqual([0.5, null, null, null, null, null, 1]);
  });

  test("ignores checks older than 7 days", () => {
    const s = computeStats([c(NOW - 8 * DAY_MS, false)], NOW);
    expect(s.uptime7d).toBeNull();
    expect(s.up).toBe(false); // still the latest known state
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test apps/status/test/stats.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/stats'`.

- [ ] **Step 3: Implement**

`apps/status/src/stats.ts`:
```ts
import type { CheckRow } from "./db";

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface SiteStats {
  up: boolean | null;
  lastCheck: number | null;
  ms: number | null;
  httpStatus: number | null;
  /** Fraction 0..1, or null when there are no checks in the window. */
  uptime24h: number | null;
  uptime7d: number | null;
  /** 7 daily buckets, oldest first. Each is an up fraction or null. */
  bars: (number | null)[];
}

function fraction(rows: CheckRow[]): number | null {
  if (rows.length === 0) return null;
  return rows.filter((r) => r.up).length / rows.length;
}

/** `checks` must all belong to one site. */
export function computeStats(checks: CheckRow[], now: number): SiteStats {
  const latest = checks.reduce<CheckRow | null>((a, b) => (a === null || b.at > a.at ? b : a), null);
  const inWindow = (days: number) => checks.filter((r) => r.at > now - days * DAY_MS && r.at <= now);
  const bars: (number | null)[] = [];
  for (let i = 0; i < 7; i++) {
    const start = now - (7 - i) * DAY_MS;
    const end = now - (6 - i) * DAY_MS;
    bars.push(fraction(checks.filter((r) => r.at > start && r.at <= end)));
  }
  return {
    up: latest?.up ?? null,
    lastCheck: latest?.at ?? null,
    ms: latest?.ms ?? null,
    httpStatus: latest?.httpStatus ?? null,
    uptime24h: fraction(inWindow(1)),
    uptime7d: fraction(inWindow(7)),
    bars,
  };
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `bun test apps/status/test/stats.test.ts`
Expected: 5 pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add apps/status/src/stats.ts apps/status/test/stats.test.ts
git commit -m "feat(status): uptime and 7-day bar stats"
```

---

### Task 9: Checker

**Files:**
- Create: `apps/status/src/checker.ts`
- Test: `apps/status/test/checker.test.ts`

- [ ] **Step 1: Write the failing test**

`apps/status/test/checker.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { checkSites, type Probe } from "../src/checker";

const entries = [
  { domain: "up.anyone", address: "up-addr" },
  { domain: "flaky.anyone", address: "flaky-addr" },
  { domain: "down.anyone", address: "down-addr" },
  { domain: "err500.anyone", address: "err-addr" },
];

describe("checkSites", () => {
  test("up, retry-then-up, down after retry, any status = up", async () => {
    const attempts: Record<string, number> = {};
    const probe: Probe = async (address) => {
      attempts[address] = (attempts[address] ?? 0) + 1;
      if (address === "up-addr") return { status: 200, ms: 120 };
      if (address === "flaky-addr" && attempts[address] === 2) return { status: 200, ms: 900 };
      if (address === "err-addr") return { status: 500, ms: 80 };
      throw new Error("timeout");
    };
    const rows = await checkSites(entries, probe, { concurrency: 2, now: () => 42 });
    const by = Object.fromEntries(rows.map((r) => [r.domain, r]));
    expect(by["up.anyone"]).toEqual({ domain: "up.anyone", at: 42, up: true, ms: 120, httpStatus: 200 });
    expect(by["flaky.anyone"]!.up).toBe(true);
    expect(by["down.anyone"]).toEqual({ domain: "down.anyone", at: 42, up: false, ms: null, httpStatus: null });
    expect(by["err500.anyone"]!.up).toBe(true);
    expect(by["err500.anyone"]!.httpStatus).toBe(500);
    expect(attempts["down-addr"]).toBe(2);
    expect(attempts["up-addr"]).toBe(1);
  });

  test("respects concurrency", async () => {
    let active = 0;
    let peak = 0;
    const probe: Probe = async () => {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep(10);
      active--;
      return { status: 200, ms: 10 };
    };
    const many = Array.from({ length: 8 }, (_, i) => ({ domain: `s${i}.anyone`, address: `a${i}` }));
    const rows = await checkSites(many, probe, { concurrency: 2, now: () => 1 });
    expect(rows.length).toBe(8);
    expect(peak).toBe(2);
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test apps/status/test/checker.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/checker'`.

- [ ] **Step 3: Implement**

`apps/status/src/checker.ts`:
```ts
import type { HostEntry } from "@anyone-tools/hosts-list";
import type { CheckRow } from "./db";

/** Resolves when any HTTP status line comes back. Rejects on timeout or connection failure. */
export type Probe = (address: string) => Promise<{ status: number; ms: number }>;

async function checkOne(entry: HostEntry, probe: Probe, at: number): Promise<CheckRow> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await probe(entry.address);
      return { domain: entry.domain, at, up: true, ms: r.ms, httpStatus: r.status };
    } catch {
      // first failure: retry once (cold hidden-service circuits are slow)
    }
  }
  return { domain: entry.domain, at, up: false, ms: null, httpStatus: null };
}

export async function checkSites(
  entries: HostEntry[],
  probe: Probe,
  opts: { concurrency: number; now: () => number },
): Promise<CheckRow[]> {
  const results: CheckRow[] = [];
  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      const entry = entries[next++]!;
      results.push(await checkOne(entry, probe, opts.now()));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
  return results;
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `bun test apps/status/test/checker.test.ts`
Expected: 2 pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add apps/status/src/checker.ts apps/status/test/checker.test.ts
git commit -m "feat(status): site checker with retry and bounded concurrency"
```

---

### Task 10: Renderer

**Files:**
- Create: `apps/status/src/render.ts`
- Test: `apps/status/test/render.test.ts`

- [ ] **Step 1: Write the failing test**

`apps/status/test/render.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { escapeHtml, renderHtml, renderJson, writeAtomic, type PageModel } from "../src/render";

const model: PageModel = {
  generatedAt: Date.UTC(2026, 10, 27, 12, 0, 0),
  listPublished: Date.UTC(2026, 10, 27, 11, 55, 0),
  checkerState: "ok",
  offlineSince: null,
  sites: [
    {
      domain: "good.anyone",
      address: "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone",
      removed: false,
      stats: { up: true, lastCheck: Date.UTC(2026, 10, 27, 11, 59), ms: 812, httpStatus: 200, uptime24h: 1, uptime7d: 0.987, bars: [null, null, null, null, 1, 0.9, 1] },
    },
    {
      domain: "<script>alert(1)</script>.anyone",
      address: "x.anyone",
      removed: true,
      stats: { up: false, lastCheck: null, ms: null, httpStatus: null, uptime24h: null, uptime7d: null, bars: [null, null, null, null, null, null, null] },
    },
  ],
};

describe("render", () => {
  test("escapeHtml", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });

  test("json shape", () => {
    const j = JSON.parse(renderJson(model));
    expect(j.generated_at).toBe("2026-11-27T12:00:00.000Z");
    expect(j.checker_state).toBe("ok");
    expect(j.sites[0]).toEqual({
      domain: "good.anyone",
      address: "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone",
      up: true,
      last_check: "2026-11-27T11:59:00.000Z",
      ms: 812,
      http_status: 200,
      uptime_24h: 1,
      uptime_7d: 0.987,
      bars: [null, null, null, null, 1, 0.9, 1],
      removed: false,
    });
  });

  test("html escapes hostile names and has no script", () => {
    const html = renderHtml(model);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;.anyone");
    expect(html).toContain("good.anyone");
    expect(html).toContain("98.7%");
    expect(html).toContain("812 ms");
  });

  test("html shows offline banner", () => {
    const html = renderHtml({ ...model, checkerState: "offline", offlineSince: Date.UTC(2026, 10, 27, 10, 0) });
    expect(html).toContain("Checker offline since 2026-11-27 10:00 UTC");
  });

  test("writeAtomic writes file and leaves no temp files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "status-"));
    await writeAtomic(dir, "status.json", "{}");
    expect(await readFile(join(dir, "status.json"), "utf8")).toBe("{}");
    expect(await readdir(dir)).toEqual(["status.json"]);
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test apps/status/test/render.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/render'`.

- [ ] **Step 3: Implement**

`apps/status/src/render.ts`:
```ts
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SiteStats } from "./stats";

export type CheckerState = "ok" | "stale-list" | "offline" | "no-list";

export interface SiteView {
  domain: string;
  address: string;
  removed: boolean;
  stats: SiteStats;
}

export interface PageModel {
  generatedAt: number;
  listPublished: number | null;
  checkerState: CheckerState;
  offlineSince: number | null;
  sites: SiteView[];
}

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
const human = (t: number | null) => (t === null ? "never" : `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`);
const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(v === 1 ? 0 : 1)}%`);

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderJson(m: PageModel): string {
  return JSON.stringify(
    {
      generated_at: iso(m.generatedAt),
      list_published: iso(m.listPublished),
      checker_state: m.checkerState,
      offline_since: iso(m.offlineSince),
      sites: m.sites.map((s) => ({
        domain: s.domain,
        address: s.address,
        up: s.stats.up,
        last_check: iso(s.stats.lastCheck),
        ms: s.stats.ms,
        http_status: s.stats.httpStatus,
        uptime_24h: s.stats.uptime24h,
        uptime_7d: s.stats.uptime7d,
        bars: s.stats.bars,
        removed: s.removed,
      })),
    },
    null,
    2,
  );
}

function barClass(v: number | null): string {
  if (v === null) return "b-none";
  if (v >= 0.99) return "b-up";
  if (v >= 0.5) return "b-part";
  return "b-down";
}

function banner(m: PageModel): string {
  switch (m.checkerState) {
    case "offline":
      return `<p class="banner">Checker offline since ${escapeHtml(human(m.offlineSince))}. Results below may be stale.</p>`;
    case "stale-list":
      return `<p class="banner">Couldn't fetch a fresh hosts list. Using the last verified list.</p>`;
    case "no-list":
      return `<p class="banner">No verified hosts list available yet.</p>`;
    default:
      return "";
  }
}

function row(s: SiteView): string {
  const state = s.stats.up === null ? "unknown" : s.stats.up ? "up" : "down";
  const bars = s.stats.bars.map((v) => `<span class="bar ${barClass(v)}" title="${pct(v)}"></span>`).join("");
  return `<tr class="${s.removed ? "removed" : ""}">
  <td><span class="dot ${state}" aria-label="${state}"></span></td>
  <td><a href="http://${escapeHtml(s.domain)}/">${escapeHtml(s.domain)}</a>${s.removed ? ' <small>(no longer listed)</small>' : ""}<br><small class="addr">${escapeHtml(s.address)}</small></td>
  <td>${pct(s.stats.uptime24h)}</td>
  <td>${pct(s.stats.uptime7d)}</td>
  <td>${s.stats.ms === null ? "—" : `${s.stats.ms} ms`}</td>
  <td class="bars">${bars}</td>
</tr>`;
}

export function renderHtml(m: PageModel): string {
  const sites = [...m.sites].sort((a, b) => Number(a.removed) - Number(b.removed) || a.domain.localeCompare(b.domain));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Anyone Network Status</title>
<style>
:root{--bg:#fff;--fg:#111;--muted:#666;--line:#e5e5e5;--up:#1a7f37;--down:#cf222e;--part:#bf8700;--none:#d0d7de}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8b949e;--line:#30363d;--none:#30363d}}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;margin:0 auto;max-width:960px;padding:24px 16px}
h1{font-size:22px;margin:0 0 4px}.meta,small{color:var(--muted)}.addr{word-break:break-all}
table{border-collapse:collapse;width:100%;margin-top:16px}th,td{border-bottom:1px solid var(--line);padding:8px 6px;text-align:left;vertical-align:top}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%}.up{background:var(--up)}.down{background:var(--down)}.unknown{background:var(--none)}
.bars{white-space:nowrap}.bar{display:inline-block;width:10px;height:18px;margin-right:2px;border-radius:2px}
.b-up{background:var(--up)}.b-part{background:var(--part)}.b-down{background:var(--down)}.b-none{background:var(--none)}
.removed{opacity:.55}.banner{border:1px solid var(--part);padding:8px 12px;border-radius:6px}
a{color:inherit}footer{margin-top:24px;font-size:13px;color:var(--muted)}
@media (max-width:640px){th:nth-child(3),td:nth-child(3),th:nth-child(5),td:nth-child(5){display:none}}
</style>
</head>
<body>
<h1>Anyone Network Status</h1>
<p class="meta">Last updated ${escapeHtml(human(m.generatedAt))} · Hosts list published ${escapeHtml(human(m.listPublished))} · ${sites.filter((s) => !s.removed).length} listed sites</p>
${banner(m)}
<table>
<thead><tr><th></th><th>Site</th><th>24h</th><th>7 days</th><th>Response</th><th>Last 7 days</th></tr></thead>
<tbody>
${sites.map(row).join("\n")}
</tbody>
</table>
<footer>Checks every registered <code>.anyone</code> name from the signed Anyone hosts list every 5 minutes, through the Anyone network. A site counts as up when it answers any HTTP response. Page content is never read or stored. Data: <a href="status.json">status.json</a>.</footer>
</body>
</html>
`;
}

export async function writeAtomic(dir: string, name: string, content: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  await writeFile(tmp, content, "utf8");
  await rename(tmp, join(dir, name));
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `bun test apps/status/test/render.test.ts`
Expected: 5 pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add apps/status/src/render.ts apps/status/test/render.test.ts
git commit -m "feat(status): static HTML and JSON renderer with atomic writes"
```

---

### Task 11: Round orchestration

**Files:**
- Create: `apps/status/src/round.ts`
- Test: `apps/status/test/round.test.ts`

- [ ] **Step 1: Write the failing test**

`apps/status/test/round.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { HostsListError, type VerifiedHostsList } from "@anyone-tools/hosts-list";
import { StatusDb } from "../src/db";
import { runRound, type RoundDeps } from "../src/round";

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
const list: VerifiedHostsList = {
  published: new Date(T0 - 60_000),
  validUntil: new Date(T0 + 86_400_000),
  signer: "s.anyone",
  entries: [
    { domain: "up.anyone", address: "up-addr" },
    { domain: "down.anyone", address: "down-addr" },
  ],
  dropped: [],
};

function deps(over: Partial<RoundDeps> = {}): RoundDeps & { files: Record<string, string>; logs: string[] } {
  const files: Record<string, string> = {};
  const logs: string[] = [];
  return {
    db: new StatusDb(":memory:"),
    socksReachable: async () => true,
    fetchList: async () => list,
    probe: async (a) => {
      if (a === "up-addr") return { status: 200, ms: 100 };
      throw new Error("timeout");
    },
    now: () => T0,
    concurrency: 2,
    log: (level, msg) => logs.push(`${level}: ${msg}`),
    write: async (name, content) => {
      files[name] = content;
    },
    files,
    logs,
    ...over,
  };
}

describe("runRound", () => {
  test("happy path records checks and writes both files", async () => {
    const d = deps();
    const m = await runRound(d);
    expect(m.checkerState).toBe("ok");
    expect(d.db.checksSince(0).length).toBe(2);
    const json = JSON.parse(d.files["status.json"]!);
    const by = Object.fromEntries(json.sites.map((s: any) => [s.domain, s]));
    expect(by["up.anyone"].up).toBe(true);
    expect(by["down.anyone"].up).toBe(false);
    expect(d.files["index.html"]).toContain("up.anyone");
  });

  test("anon client down → no checks recorded, offline state with since", async () => {
    const d = deps({ socksReachable: async () => false });
    const m = await runRound(d);
    expect(m.checkerState).toBe("offline");
    expect(m.offlineSince).toBe(T0);
    expect(d.db.checksSince(0).length).toBe(0);
    expect(d.files["index.html"]).toContain("Checker offline since");
  });

  test("fetch failure falls back to last good list", async () => {
    const d = deps();
    await runRound(d);
    d.fetchList = async () => {
      throw new HostsListError("fetch", "all unreachable");
    };
    d.now = () => T0 + 300_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("stale-list");
    expect(d.db.checksSince(0).length).toBe(4);
  });

  test("tampered list is rejected loudly and not used", async () => {
    const d = deps({
      fetchList: async () => {
        throw new HostsListError("signature", "bad sig");
      },
    });
    const m = await runRound(d);
    expect(m.checkerState).toBe("no-list");
    expect(d.logs.some((l) => l.startsWith("error:") && l.includes("signature"))).toBe(true);
    expect(d.db.checksSince(0).length).toBe(0);
  });

  test("expired last-good list is not used", async () => {
    const d = deps();
    await runRound(d);
    d.fetchList = async () => {
      throw new HostsListError("fetch", "down");
    };
    d.now = () => T0 + 2 * 86_400_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("no-list");
  });

  test("prunes checks older than 7 days", async () => {
    const d = deps();
    d.db.insertChecks([{ domain: "up.anyone", at: T0 - 8 * 86_400_000, up: true, ms: 1, httpStatus: 200 }]);
    await runRound(d);
    expect(d.db.checksSince(0).every((c) => c.at === T0)).toBe(true);
  });

  test("offline_since clears after recovery", async () => {
    const d = deps({ socksReachable: async () => false });
    await runRound(d);
    d.socksReachable = async () => true;
    const m = await runRound(d);
    expect(m.offlineSince).toBeNull();
    expect(m.checkerState).toBe("ok");
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test apps/status/test/round.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/round'`.

- [ ] **Step 3: Implement**

`apps/status/src/round.ts`:
```ts
import { HostsListError, TAMPER_CODES, type HostEntry, type VerifiedHostsList } from "@anyone-tools/hosts-list";
import { checkSites, type Probe } from "./checker";
import type { StatusDb } from "./db";
import { renderHtml, renderJson, type CheckerState, type PageModel } from "./render";
import { computeStats, DAY_MS } from "./stats";

export type LogLevel = "info" | "warn" | "error";

export interface RoundDeps {
  db: StatusDb;
  socksReachable: () => Promise<boolean>;
  fetchList: () => Promise<VerifiedHostsList>;
  probe: Probe;
  now: () => number;
  concurrency: number;
  log: (level: LogLevel, msg: string) => void;
  write: (name: string, content: string) => Promise<void>;
}

interface StoredList {
  published: number;
  validUntil: number;
  entries: HostEntry[];
}

const META_LIST = "last_good_list";
const META_OFFLINE = "offline_since";

function loadLastGood(db: StatusDb): StoredList | null {
  const raw = db.getMeta(META_LIST);
  return raw ? (JSON.parse(raw) as StoredList) : null;
}

export function buildModel(db: StatusDb, now: number, state: CheckerState): PageModel {
  const checks = db.checksSince(now - 7 * DAY_MS);
  const offline = db.getMeta(META_OFFLINE);
  const last = loadLastGood(db);
  return {
    generatedAt: now,
    listPublished: last?.published ?? null,
    checkerState: state,
    offlineSince: offline ? Number(offline) : null,
    sites: db.sites().map((s) => ({
      domain: s.domain,
      address: s.address,
      removed: s.removed,
      stats: computeStats(
        checks.filter((c) => c.domain === s.domain),
        now,
      ),
    })),
  };
}

async function publish(d: RoundDeps, now: number, state: CheckerState): Promise<PageModel> {
  const model = buildModel(d.db, now, state);
  await d.write("status.json", renderJson(model));
  await d.write("index.html", renderHtml(model));
  return model;
}

export async function runRound(d: RoundDeps): Promise<PageModel> {
  const now = d.now();

  if (!(await d.socksReachable())) {
    if (!d.db.getMeta(META_OFFLINE)) d.db.setMeta(META_OFFLINE, String(now));
    d.log("warn", "anon SOCKS port unreachable; skipping round");
    return publish(d, now, "offline");
  }
  d.db.deleteMeta(META_OFFLINE);

  let entries: HostEntry[];
  let state: CheckerState = "ok";
  try {
    const list = await d.fetchList();
    const stored: StoredList = {
      published: list.published.getTime(),
      validUntil: list.validUntil.getTime(),
      entries: list.entries,
    };
    d.db.setMeta(META_LIST, JSON.stringify(stored));
    d.db.syncSites(list.entries, now);
    if (list.dropped.length) d.log("warn", `dropped malformed entries: ${list.dropped.map((e) => e.domain).join(", ")}`);
    entries = list.entries;
  } catch (e) {
    const err = e instanceof HostsListError ? e : new HostsListError("fetch", String(e));
    const tamper = TAMPER_CODES.includes(err.code);
    d.log(tamper ? "error" : "warn", `hosts list rejected (${err.code}): ${err.message}`);
    const last = loadLastGood(d.db);
    if (!last || last.validUntil <= now) return publish(d, now, "no-list");
    entries = last.entries;
    state = "stale-list";
  }

  const rows = await checkSites(entries, d.probe, { concurrency: d.concurrency, now: d.now });
  d.db.insertChecks(rows);
  d.db.prune(now - 7 * DAY_MS);
  d.db.setMeta("last_round_at", String(now));
  d.log("info", `checked ${rows.length} sites: ${rows.filter((r) => r.up).length} up`);
  return publish(d, now, state);
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `bun test apps/status/test/round.test.ts`
Expected: 7 pass, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add apps/status/src/round.ts apps/status/test/round.test.ts
git commit -m "feat(status): round orchestration with offline, stale-list, tamper handling"
```

---

### Task 12: Config and main entry point

**Files:**
- Create: `apps/status/src/config.ts`, `apps/status/src/main.ts`
- Test: `apps/status/test/config.test.ts`

- [ ] **Step 1: Write the failing test**

`apps/status/test/config.test.ts`:
```ts
import { describe, expect, test } from "bun:test";
import { loadConfig, msUntilNextMark } from "../src/config";

describe("config", () => {
  test("defaults", () => {
    expect(loadConfig({})).toEqual({
      socksHost: "127.0.0.1",
      socksPort: 9050,
      dbPath: "/var/lib/anyone-status/status.db",
      outDir: "/var/www/anyone-status",
      intervalMs: 300_000,
      siteTimeoutMs: 60_000,
      concurrency: 2,
    });
  });

  test("env overrides", () => {
    const c = loadConfig({ SOCKS_PORT: "9150", DB_PATH: "./tmp/s.db", OUT_DIR: "./tmp/www", INTERVAL_MS: "60000" });
    expect(c.socksPort).toBe(9150);
    expect(c.dbPath).toBe("./tmp/s.db");
    expect(c.intervalMs).toBe(60_000);
  });

  test("rejects garbage numbers", () => {
    expect(() => loadConfig({ SOCKS_PORT: "abc" })).toThrow(/SOCKS_PORT/);
  });

  test("msUntilNextMark aligns to interval", () => {
    expect(msUntilNextMark(1_000, 300_000)).toBe(299_000);
    expect(msUntilNextMark(300_000, 300_000)).toBe(300_000);
  });
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `bun test apps/status/test/config.test.ts`
Expected: FAIL with a message like `Cannot find module '../src/config'`.

- [ ] **Step 3: Implement the config**

`apps/status/src/config.ts`:
```ts
export interface StatusConfig {
  socksHost: string;
  socksPort: number;
  dbPath: string;
  outDir: string;
  intervalMs: number;
  siteTimeoutMs: number;
  concurrency: number;
}

function int(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${key} must be a positive integer, got "${raw}"`);
  return n;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): StatusConfig {
  return {
    socksHost: env.SOCKS_HOST || "127.0.0.1",
    socksPort: int(env, "SOCKS_PORT", 9050),
    dbPath: env.DB_PATH || "/var/lib/anyone-status/status.db",
    outDir: env.OUT_DIR || "/var/www/anyone-status",
    intervalMs: int(env, "INTERVAL_MS", 300_000),
    siteTimeoutMs: int(env, "SITE_TIMEOUT_MS", 60_000),
    concurrency: int(env, "CONCURRENCY", 2),
  };
}

export function msUntilNextMark(now: number, intervalMs: number): number {
  return intervalMs - (now % intervalMs);
}
```

- [ ] **Step 4: Run the test and confirm it passes**

Run: `bun test apps/status/test/config.test.ts`
Expected: 4 pass, 0 fail.

- [ ] **Step 5: Implement main.ts**

`apps/status/src/main.ts`:
```ts
import { fetchVerifiedHostsList, httpGet, socksDial, tcpReachable } from "@anyone-tools/hosts-list";
import { loadConfig, msUntilNextMark } from "./config";
import { StatusDb } from "./db";
import { writeAtomic } from "./render";
import { runRound, type LogLevel } from "./round";

const cfg = loadConfig();
const db = new StatusDb(cfg.dbPath);
const dial = socksDial({ host: cfg.socksHost, port: cfg.socksPort });
const log = (level: LogLevel, msg: string) =>
  (level === "error" ? console.error : console.log)(`${new Date().toISOString()} ${level.toUpperCase()} ${msg}`);

const deps = {
  db,
  socksReachable: () => tcpReachable(cfg.socksHost, cfg.socksPort, 3_000),
  fetchList: () =>
    fetchVerifiedHostsList({
      get: (host, path) => httpGet(dial, host, path, { timeoutMs: cfg.siteTimeoutMs, readBody: true, maxBodyBytes: 2_000_000 }),
      now: () => new Date(),
    }),
  probe: async (address: string) => {
    const r = await httpGet(dial, address, "/", { timeoutMs: cfg.siteTimeoutMs, readBody: false });
    return { status: r.status, ms: r.ms };
  },
  now: () => Date.now(),
  concurrency: cfg.concurrency,
  log,
  write: (name: string, content: string) => writeAtomic(cfg.outDir, name, content),
};

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    stopping = true;
    log("info", `${sig} received; shutting down`);
    db.close();
    process.exit(0);
  });
}

log("info", `anyone-status starting: socks ${cfg.socksHost}:${cfg.socksPort}, out ${cfg.outDir}`);
const once = process.argv.includes("--once");
while (!stopping) {
  try {
    await runRound(deps);
  } catch (e) {
    log("error", `round failed: ${(e as Error).stack ?? e}`);
  }
  if (once) break;
  await Bun.sleep(msUntilNextMark(Date.now(), cfg.intervalMs));
}
db.close();
```

- [ ] **Step 6: Smoke-run with no anon client (expect the offline state)**

Run:
```bash
mkdir -p tmp && SOCKS_PORT=59999 DB_PATH=./tmp/status.db OUT_DIR=./tmp/www bun apps/status/src/main.ts --once && cat tmp/www/status.json
```
Expected: the log line `WARN anon SOCKS port unreachable; skipping round`, then JSON with `"checker_state": "offline"`.

- [ ] **Step 7: Run the full suite and the typecheck**

Run: `bun test && bun run typecheck`
Expected: all tests pass, and typecheck exits 0.

- [ ] **Step 8: Commit**

```bash
git add apps/status/src/config.ts apps/status/src/main.ts apps/status/test/config.test.ts
git commit -m "feat(status): config, main loop, --once flag"
```

---

### Task 13: Deploy files and owner guides

**Files:**
- Create: `apps/status/deploy/anyone-status.service`, `apps/status/deploy/nginx-anyone-status.conf`, `apps/status/deploy/anonrc.snippet`, `docs/status/run-locally.md`, `docs/status/deploy-guide.md`, `docs/status/name-guide.md`

- [ ] **Step 1: Write the deploy files**

`apps/status/deploy/anyone-status.service`:
```ini
[Unit]
Description=Anyone network status checker
After=network-online.target anon.service
Wants=network-online.target

[Service]
Type=simple
User=anyone-status
Group=anyone-status
WorkingDirectory=/opt/anyone-tools
ExecStart=/usr/local/bin/bun apps/status/src/main.ts
Environment=DB_PATH=/var/lib/anyone-status/status.db
Environment=OUT_DIR=/var/www/anyone-status
Restart=always
RestartSec=10
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/anyone-status /var/www/anyone-status
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

`apps/status/deploy/anonrc.snippet` (append to `/etc/anon/anonrc`):
```
# anyone-status: client + one hidden service. No relay / exit settings.
SocksPort 127.0.0.1:9050
HiddenServiceDir /var/lib/anon/status/
HiddenServicePort 80 127.0.0.1:8090
```

`apps/status/deploy/nginx-anyone-status.conf` (replace `STATUS_DOMAIN` with the real domain during deploy):
```nginx
# Hidden service: anon forwards to here. Localhost only.
server {
    listen 127.0.0.1:8090;
    server_name _;
    root /var/www/anyone-status;
    index index.html;
    server_tokens off;
    access_log off;
    add_header Referrer-Policy no-referrer always;
    add_header Cache-Control "no-cache" always;
    location / { try_files $uri $uri/ =404; }
}

# Public site. certbot --nginx adds the 443/TLS block.
server {
    listen 80;
    listen [::]:80;
    server_name STATUS_DOMAIN;
    root /var/www/anyone-status;
    index index.html;
    server_tokens off;
    access_log off;
    add_header Referrer-Policy no-referrer always;
    add_header Cache-Control "no-cache" always;
    location / { try_files $uri $uri/ =404; }
}
```

- [ ] **Step 2: Write `docs/status/run-locally.md`**

````markdown
# Run the status checker on your own computer

This guide runs the checker against the real Anyone network, on your own machine.

## 1. Start an Anyone client

```bash
npx @anyone-protocol/anyone-client
```

Leave this terminal open. The client is ready when it prints `Bootstrapped 100%`. It listens on `127.0.0.1:9050` and runs as a client only. It does not run a relay.

## 2. Run one round

Open a second terminal and run:

```bash
cd ~/anyone-tools
mkdir -p tmp
DB_PATH=./tmp/status.db OUT_DIR=./tmp/www bun apps/status/src/main.ts --once
```

You should see a line like `checked 11 sites: N up`.

## 3. Look at the results

- **Summary data:** `cat tmp/www/status.json`
- **The page:** open `tmp/www/index.html` in your browser.

## 4. Keep it running

Run the same command without `--once`. It then checks every 5 minutes. Press Ctrl+C to stop it.

## Stop everything

Press Ctrl+C in both terminals. To delete the local data, run `rm -rf tmp`.
````

- [ ] **Step 3: Write `docs/status/deploy-guide.md`**

````markdown
# Deploy the status page to a VPS

This guide is for a fresh Debian 12 or Ubuntu 24.04 VPS that is used only for this project. Run every command as root unless the step says otherwise.

## 1. Point your domain at the VPS

At your domain registrar, create an `A` record for the status domain (for example `status.example.com`) that points to the VPS's IP address. DNS can take a few minutes to update.

## 2. Install the packages

```bash
apt update && apt install -y nginx certbot python3-certbot-nginx git curl unzip
curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash
```

Install the Anyone client from Anyone's apt repository. Follow the official instructions in their docs, then check the version:

```bash
anon --version
```

## 3. Get the code

```bash
useradd --system --home /nonexistent --shell /usr/sbin/nologin anyone-status
git clone <your repo URL> /opt/anyone-tools
cd /opt/anyone-tools && bun install --production
mkdir -p /var/lib/anyone-status /var/www/anyone-status
chown anyone-status:anyone-status /var/lib/anyone-status /var/www/anyone-status
```

## 4. Configure the Anyone client

```bash
cat apps/status/deploy/anonrc.snippet >> /etc/anon/anonrc
systemctl restart anon
sleep 60
cat /var/lib/anon/status/hostname
```

The last command prints your `.anyone` address. Save it somewhere safe.

## 5. Back up the hidden-service keys (do not skip this)

```bash
tar czf /root/anyone-status-hs-keys.tgz -C /var/lib/anon status
```

Copy that file off the server, to your computer or a password manager. **Whoever has these keys controls the `.anyone` address. If you lose them, the address is gone forever.**

## 6. Configure nginx and TLS

```bash
sed "s/STATUS_DOMAIN/status.example.com/" apps/status/deploy/nginx-anyone-status.conf > /etc/nginx/sites-available/anyone-status
ln -s /etc/nginx/sites-available/anyone-status /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
certbot --nginx -d status.example.com
```

## 7. Start the checker

```bash
cp apps/status/deploy/anyone-status.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now anyone-status
journalctl -u anyone-status -f
```

Within about 5 minutes you should see `checked N sites`. Press Ctrl+C to stop watching the log. The checker keeps running.

## 8. Check that it works

- **Public page:** open `https://status.example.com`.
- **Hidden service:** with AnyoneVPN on, open `http://<your .anyone address>/`.

## Updating later

```bash
cd /opt/anyone-tools && git pull && bun install --production && systemctl restart anyone-status
```

## Privacy note

The public site and the hidden service run on the same server, so anyone who compares the two can tell where the hidden service is hosted. That is fine for a public status page, because there is nothing to hide. Do not reuse this setup for a site that needs to stay anonymous.
````

- [ ] **Step 4: Write `docs/status/name-guide.md`**

````markdown
# Give the status page a .anyone name

This links a short name such as `status.anyone` to the long hidden-service address.

1. Buy the name `status.anyone`, or any free `.anyone` name, at Unstoppable Domains, using your crypto wallet.
2. In your Unstoppable Domains dashboard, open the domain and go to **Records** (on some versions of the dashboard this is called **Crypto addresses** or **Manage**).
3. Add a record:
   - **Key:** `token.ANYONE.ANYONE.ANYONE.address`
   - **Value:** your full hidden-service address from `/var/lib/anon/status/hostname`, for example `abcd...xyz.anyone`
4. Save it and confirm the transaction in your wallet. This costs a small network fee on Base.
5. Wait 5 to 30 minutes for Anyone's indexer to pick up the change.
6. With AnyoneVPN on, open `http://gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone/tld/anyone` and look for your name in the list.
7. The status page also lists your own site on its next round.

The screen names in your Unstoppable Domains dashboard may differ from the ones above. The **key** and **value** are what matter.
````

- [ ] **Step 5: Commit**

```bash
git add apps/status/deploy docs/status
git commit -m "docs(status): deploy files, local run, VPS deploy, and naming guides"
```

---

### Task 14: Live network test (manual, requires an Anyone client)

**Files:** none (verification only)

- [ ] **Step 1: Start a local Anyone client**

Run in a separate terminal: `npx @anyone-protocol/anyone-client`
Expected: it bootstraps to 100%, and port 9050 is listening (`ss -ltn | grep 9050`).

- [ ] **Step 2: Run one live round**

Run: `cd ~/anyone-tools && DB_PATH=./tmp/live.db OUT_DIR=./tmp/live bun apps/status/src/main.ts --once`
Expected: `checked N sites: M up`. N matches the current list, which had 11 names on 2026-11-27.

- [ ] **Step 3: Check the results against what we observed**

Run: `bun -e 'const j=await Bun.file("tmp/live/status.json").json(); for (const s of j.sites) console.log(s.up ? "UP  " : "DOWN", s.domain, s.ms ?? "")'`
Expected: `anondrop.anyone` and the `dns-live-*` entries show UP. `vps-directory.anyone` shows DOWN if it is still offline, as it was on 2026-11-27. Note any difference from that day in the PR description. Differences are not failures, because the network changes.

- [ ] **Step 4: Open the page and look at it**

Open `tmp/live/index.html` in a browser. Check that it reads clearly in both light and dark mode and at phone width.

- [ ] **Step 5: Record the outcome**

Add one line to `docs/status/run-locally.md` under a new heading "Last verified", giving the date and the up/down counts. Then commit:
```bash
git add docs/status/run-locally.md
git commit -m "docs(status): record live network verification"
```

---

## Out of this plan

- **VPS provisioning and deployment:** this is an owner action, done with `docs/status/deploy-guide.md` once the owner has chosen a VPS and a domain.
- **Buying the UNS name:** an owner action, done with `docs/status/name-guide.md`.
- **Part 2 (`anyone-host`):** it gets its own plan.

---

## Implementation notes

Deliberate deviations from this plan, made during implementation and review:

- **HTTP limits:** `httpGet` caps the header block (16 KiB) and body (`maxBodyBytes`, 2 MB for the list), counts the dial inside the timeout, honours `Content-Length`, parses chunk sizes strictly, and handles sockets that error or close before handlers attach.
- **Domain pattern:** `DOMAIN_PATTERN` (strict lowercase LDH labels under `.anyone`, 253 chars max) is applied in the verifier and again in the renderer before a name becomes a link. Duplicate domains keep their first valid line; later ones go to `dropped`.
- **Bounds:** the verifier rejects `published` more than 5 minutes in the future, `valid-until` before `published`, and windows over 7 days (code `bounds`); the parser rejects timestamps `Date` would roll over (code `parse`). The future-skew message names the local clock.
- **Signer fallback:** `fetchVerifiedHostsList` keeps the most serious error across signers, and on success returns `rejected[]` so a tampered document from an earlier signer is still logged.
- **Bootstrap heuristic:** a stale-list round where every probe fails is treated as "anon not bootstrapped" (nothing recorded, `offline`), unless a non-`fetch` error proved the client can reach signers.
- **Journald markers:** under systemd (`JOURNAL_STREAM` set) log lines carry `<N>` priority prefixes; every line is sanitised (C0/C1 controls, U+2028/U+2029) centrally.
- **Config and startup:** separate `LIST_TIMEOUT_MS`, range-checked config, fail-fast exit codes, crash handlers, temp-file sweep, a round-duration log and a warning when a round outlasts the interval.
- **`anonrc.client` replaces `anonrc.snippet`:** the deploy guide installs a complete client-only anonrc instead of appending to the packaged one, so no relay settings survive.
- **`anon@default`:** docs check `anon@default`, the real unit; plain `anon` is a wrapper that always reports active.
- **`wire.ts`:** the round deps are built by `buildDeps(cfg, {dial, db, log, write, now?, socksReachable?})`, so `main.ts` is thin and `test/integration.test.ts` drives a full round through the real wiring with a fake dial.
