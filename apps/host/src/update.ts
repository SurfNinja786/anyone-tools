import { sanitizeLogLine } from "@anyone-tools/common";
import { ed25519 } from "@noble/curves/ed25519";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { sha256Hex } from "./hash";
import { NetError, type Net } from "./net";
import { PATHS } from "./paths";
import { isNotFound, run, type Sys } from "./sys";
import { TIMEOUTS } from "./system/timeouts";
import { RELEASE_PUBLIC_KEY, RELEASE_PUBLIC_KEY_PLACEHOLDER, REPO, REPO_PLACEHOLDER, VERSION } from "./version";

export class UpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateError";
  }
}

export type Arch = "amd64" | "arm64";

export function assetName(arch: Arch): string {
  return `anyone-host-linux-${arch}`;
}

const SUM_LINE = /^([0-9a-f]{64}) [ *](\S+)$/;

/** name → lowercase hex SHA-256, from `sha256sum` output. */
export function parseSha256Sums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = SUM_LINE.exec(line);
    if (!m) throw new UpdateError(`SHA256SUMS has a malformed line: ${sanitizeLogLine(line.slice(0, 120))}`);
    if (out.has(m[2]!)) throw new UpdateError(`SHA256SUMS lists ${sanitizeLogLine(m[2]!.slice(0, 120))} twice`);
    out.set(m[2]!, m[1]!);
  }
  return out;
}

/** `sha256sum` text format, sorted by name. */
export function formatSha256Sums(files: { name: string; bytes: Uint8Array }[]): string {
  return [...files]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((f) => `${sha256Hex(f.bytes)}  ${f.name}\n`)
    .join("");
}

export function parseVersionTag(tag: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function isNewer(tag: string, current: string): boolean {
  const a = parseVersionTag(tag);
  const b = parseVersionTag(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

export interface ReleaseInfo {
  tag: string;
  /** asset name → download URL, only for URLs under this repo's downloads for this tag. */
  assets: Map<string, string>;
}

/** An asset URL we accept: https://github.com/<repo>/releases/download/<tag>/…, nothing else. */
function releaseAssetUrl(raw: string, repo: string, tag: string): boolean {
  if (raw.includes("..") || /%2e/i.test(raw)) return false; // no dot segments, plain or encoded
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.origin !== "https://github.com" || u.username || u.password) return false;
  return u.pathname.toLowerCase().startsWith(`/${repo}/releases/download/${tag}/`.toLowerCase());
}

export function parseRelease(json: unknown, repo: string): ReleaseInfo {
  const o = json as { tag_name?: unknown; assets?: unknown };
  if (typeof o?.tag_name !== "string" || !Array.isArray(o.assets)) throw new UpdateError("GitHub's release answer has an unexpected shape");
  const tag = o.tag_name;
  const assets = new Map<string, string>();
  for (const a of o.assets as { name?: unknown; browser_download_url?: unknown }[]) {
    if (typeof a?.name === "string" && typeof a.browser_download_url === "string" && releaseAssetUrl(a.browser_download_url, repo, tag)) {
      assets.set(a.name, a.browser_download_url);
    }
  }
  return { tag, assets };
}

export interface UpdateDeps {
  sys: Sys;
  net: Net;
  confirm: (question: string) => Promise<boolean>;
  out: (line: string) => void;
  arch: Arch;
  repo?: string;
  /** Hex Ed25519 key that must have signed SHA256SUMS. Default RELEASE_PUBLIC_KEY. */
  publicKey?: string;
  current?: string;
  binaryPath?: string;
}

const decode = (b: Uint8Array) => new TextDecoder().decode(b);
/** Small files (the release JSON, SHA256SUMS, its signature): one deadline each. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** The binary is streamed to disk; a slow VPS link gets 15 minutes. */
export const DOWNLOAD_BINARY_TIMEOUT_MS = 15 * 60_000;
export const MAX_BINARY_BYTES = 200 * 1024 * 1024;
/**
 * Temp binaries older than this are left over from an interrupted update and are removed. An hour
 * is longer than a running update can hold one: the 15 min download plus the confirm prompt.
 */
export const STALE_TEMP_MS = 60 * 60_000;
const TEMP_NAME = /^\.anyone-host\.(\d{1,16})\.[0-9a-f-]{36}\.new$/;
/** SHA256SUMS.sig is the raw 64-byte Ed25519 signature over the exact bytes of SHA256SUMS. */
export const SIGNATURE_ASSET = "SHA256SUMS.sig";
const SIGNATURE_BYTES = 64;

/** HTTPS only, on every redirect hop (Net.httpsGet). Network failures are NetError. */
async function download(net: Net, url: string, maxBytes: number): Promise<Uint8Array> {
  const r = await net.httpsGet(url, { maxBytes, timeoutMs: DOWNLOAD_TIMEOUT_MS });
  if (r.status !== 200) throw new UpdateError(`download failed: HTTP ${r.status} for ${sanitizeLogLine(url.slice(0, 300))}`);
  return r.body;
}

/**
 * Removes `.anyone-host.<ms>.<uuid>.new` files in `dir` older than STALE_TEMP_MS, or dated more
 * than STALE_TEMP_MS in the future (written before the clock stepped back).
 */
async function removeStaleTemps(sys: Sys, dir: string): Promise<void> {
  let names: string[];
  try {
    names = await sys.readdir(dir);
  } catch (e) {
    if (isNotFound(e)) return;
    throw e;
  }
  const now = sys.now();
  for (const name of names) {
    const m = TEMP_NAME.exec(name);
    if (!m) continue;
    const ts = Number(m[1]);
    if (now - ts >= STALE_TEMP_MS || ts > now + STALE_TEMP_MS) await sys.rm(posix.join(dir, name));
  }
}

/**
 * True when `sig` is the raw 64-byte Ed25519 signature of `sums` under `publicKeyHex`. The one
 * check `update` trusts; sign-release.ts runs it on what it just signed.
 */
export function verifySignature(sums: Uint8Array, sig: Uint8Array, publicKeyHex: string): boolean {
  if (sig.length !== SIGNATURE_BYTES || !/^[0-9a-f]{64}$/.test(publicKeyHex)) return false;
  try {
    return ed25519.verify(sig, sums, Buffer.from(publicKeyHex, "hex"));
  } catch {
    return false;
  }
}

/**
 * Checks GitHub Releases for a newer version. Downloads SHA256SUMS and SHA256SUMS.sig, verifies
 * the signature against RELEASE_PUBLIC_KEY before trusting any hash, then streams this arch's
 * binary into a new temp file beside the old one while hashing it. On a match it asks, test-runs
 * the new binary, renames it over the old one and fsyncs the folder. Any failure removes the temp
 * file and leaves the old binary alone.
 */
export async function runUpdate(deps: UpdateDeps): Promise<"updated" | "current" | "cancelled"> {
  const repo = deps.repo ?? REPO;
  const publicKey = deps.publicKey ?? RELEASE_PUBLIC_KEY;
  const current = deps.current ?? VERSION;
  const binaryPath = deps.binaryPath ?? PATHS.binary;
  const dir = posix.dirname(binaryPath);
  if (repo === REPO_PLACEHOLDER) {
    throw new UpdateError("this build does not know its release repository yet (REPO is unset), so it cannot update itself");
  }
  if (publicKey === RELEASE_PUBLIC_KEY_PLACEHOLDER || !/^[0-9a-f]{64}$/.test(publicKey)) {
    throw new UpdateError("this build has no release signing key (RELEASE_PUBLIC_KEY is unset), so it cannot verify an update");
  }
  await removeStaleTemps(deps.sys, dir);

  const api = `https://api.github.com/repos/${repo}/releases/latest`;
  let json: unknown;
  try {
    json = JSON.parse(decode(await download(deps.net, api, 1 << 20)));
  } catch (e) {
    if (!(e instanceof NetError || e instanceof SyntaxError)) throw e;
    throw new UpdateError(`could not read the latest release from GitHub: ${sanitizeLogLine(e.message)}`);
  }
  const rel = parseRelease(json, repo);
  const tagVersion = parseVersionTag(rel.tag);
  if (!tagVersion || !parseVersionTag(current)) {
    throw new UpdateError(`cannot compare versions (${sanitizeLogLine(rel.tag.slice(0, 100))} vs ${sanitizeLogLine(current.slice(0, 100))})`);
  }
  if (!isNewer(rel.tag, current)) {
    deps.out(`anyone-host ${current} is the latest version.`);
    return "current";
  }
  const name = assetName(deps.arch);
  for (const needed of [name, "SHA256SUMS", SIGNATURE_ASSET]) {
    if (!rel.assets.has(needed)) throw new UpdateError(`release ${rel.tag} has no ${needed}`);
  }
  const sums = await download(deps.net, rel.assets.get("SHA256SUMS")!, 65_536);
  const sig = await download(deps.net, rel.assets.get(SIGNATURE_ASSET)!, 1024);
  if (sig.length !== SIGNATURE_BYTES) {
    throw new UpdateError(`${SIGNATURE_ASSET} of ${rel.tag} is ${sig.length} bytes; it must be the raw 64 bytes of an Ed25519 signature`);
  }
  if (!verifySignature(sums, sig, publicKey)) {
    throw new UpdateError(`the signature on SHA256SUMS of ${rel.tag} does not verify with this build's release key. Nothing was changed.`);
  }
  const expected = parseSha256Sums(decode(sums)).get(name);
  if (!expected) throw new UpdateError(`SHA256SUMS of ${rel.tag} has no checksum for ${name}`);

  const want = `anyone-host ${tagVersion.join(".")}`;
  const tmp = posix.join(dir, `.anyone-host.${deps.sys.now()}.${crypto.randomUUID()}.new`);
  // Exclusive and no-follow: a file or symlink planted at the temp name is refused, never written through.
  const file = await deps.sys.createFile(tmp, 0o755);
  try {
    const hash = createHash("sha256");
    const r = await deps.net.httpsDownload(
      rel.assets.get(name)!,
      async (chunk) => {
        hash.update(chunk);
        await file.write(chunk);
      },
      { maxBytes: MAX_BINARY_BYTES, timeoutMs: DOWNLOAD_BINARY_TIMEOUT_MS },
    );
    if (r.status !== 200) throw new UpdateError(`download failed: HTTP ${r.status} for ${name}`);
    const actual = hash.digest("hex");
    if (actual !== expected) {
      throw new UpdateError(`checksum mismatch for ${name}: expected ${expected}, got ${actual}. Nothing was changed.`);
    }
    await file.close(); // fsynced
    deps.out(`Downloaded ${name} ${rel.tag} (${r.bytes} bytes). Its signed SHA-256 matches.`);
    if (!(await deps.confirm(`Replace ${binaryPath} (${current}) with ${rel.tag}?`))) {
      await file.abort();
      deps.out("Update cancelled. Nothing was changed.");
      return "cancelled";
    }
    const reported = (await run(deps.sys, tmp, ["--version"], { timeoutMs: TIMEOUTS.newBinaryVersion })).trim(); // a timeout throws
    if (reported !== want) {
      throw new UpdateError(`the new binary reports "${sanitizeLogLine(reported.slice(0, 200))}", expected "${want}". Nothing was changed.`);
    }
    await deps.sys.rename(tmp, binaryPath);
  } catch (e) {
    await file.abort();
    throw e;
  }
  await deps.sys.fsyncDir(dir);
  deps.out(`Updated to ${rel.tag}.`);
  return "updated";
}
