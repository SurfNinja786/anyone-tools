import { sanitizeLogLine } from "@anyone-tools/common";
import { posix } from "node:path";
import { sha256Hex } from "./hash";
import { NetError, type Net } from "./net";
import { PATHS } from "./paths";
import { run, type Sys } from "./sys";
import { TIMEOUTS } from "./system/timeouts";
import { REPO, REPO_PLACEHOLDER, VERSION } from "./version";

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
  /** asset name → download URL, only for URLs under this repo's release downloads. */
  assets: Map<string, string>;
}

export function parseRelease(json: unknown, repo: string): ReleaseInfo {
  const o = json as { tag_name?: unknown; assets?: unknown };
  if (typeof o?.tag_name !== "string" || !Array.isArray(o.assets)) throw new UpdateError("GitHub's release answer has an unexpected shape");
  const prefix = `https://github.com/${repo}/releases/download/`;
  const assets = new Map<string, string>();
  for (const a of o.assets as { name?: unknown; browser_download_url?: unknown }[]) {
    if (typeof a?.name === "string" && typeof a.browser_download_url === "string" && a.browser_download_url.startsWith(prefix)) {
      assets.set(a.name, a.browser_download_url);
    }
  }
  return { tag: o.tag_name, assets };
}

export interface UpdateDeps {
  sys: Sys;
  net: Net;
  confirm: (question: string) => Promise<boolean>;
  out: (line: string) => void;
  arch: Arch;
  repo?: string;
  current?: string;
  binaryPath?: string;
}

const decode = (b: Uint8Array) => new TextDecoder().decode(b);
/** One deadline per download, every redirect hop and the body included. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const MAX_BINARY_BYTES = 200 * 1024 * 1024;

/** HTTPS only, on every redirect hop (Net.httpsGet). Network failures are NetError. */
async function download(net: Net, url: string, maxBytes: number): Promise<Uint8Array> {
  const r = await net.httpsGet(url, { maxBytes, timeoutMs: DOWNLOAD_TIMEOUT_MS });
  if (r.status !== 200) throw new UpdateError(`download failed: HTTP ${r.status} for ${sanitizeLogLine(url.slice(0, 300))}`);
  return r.body;
}

/**
 * Checks GitHub Releases for a newer version; downloads this arch's binary and SHA256SUMS,
 * verifies the hash, asks, test-runs the new binary, then renames it over the old one.
 */
export async function runUpdate(deps: UpdateDeps): Promise<"updated" | "current" | "cancelled"> {
  const repo = deps.repo ?? REPO;
  const current = deps.current ?? VERSION;
  const binaryPath = deps.binaryPath ?? PATHS.binary;
  if (repo === REPO_PLACEHOLDER) {
    throw new UpdateError("this build does not know its release repository yet (REPO is unset), so it cannot update itself");
  }
  const api = `https://api.github.com/repos/${repo}/releases/latest`;
  let json: unknown;
  try {
    json = JSON.parse(decode(await download(deps.net, api, 1 << 20)));
  } catch (e) {
    if (!(e instanceof NetError || e instanceof SyntaxError)) throw e;
    throw new UpdateError(`could not read the latest release from GitHub: ${sanitizeLogLine(e.message)}`);
  }
  const rel = parseRelease(json, repo);
  if (!isNewer(rel.tag, current)) {
    deps.out(`anyone-host ${current} is the latest version.`);
    return "current";
  }
  const name = assetName(deps.arch);
  const binUrl = rel.assets.get(name);
  const sumsUrl = rel.assets.get("SHA256SUMS");
  if (!binUrl || !sumsUrl) throw new UpdateError(`release ${rel.tag} has no ${binUrl ? "SHA256SUMS" : name}`);
  const expected = parseSha256Sums(decode(await download(deps.net, sumsUrl, 65_536))).get(name);
  if (!expected) throw new UpdateError(`SHA256SUMS of ${rel.tag} has no checksum for ${name}`);
  const bin = await download(deps.net, binUrl, MAX_BINARY_BYTES);
  const actual = sha256Hex(bin);
  if (actual !== expected) {
    throw new UpdateError(`checksum mismatch for ${name}: expected ${expected}, got ${actual}. Nothing was changed.`);
  }
  deps.out(`Downloaded ${name} ${rel.tag} (${bin.length} bytes). Its SHA-256 matches SHA256SUMS.`);
  if (!(await deps.confirm(`Replace ${binaryPath} (${current}) with ${rel.tag}?`))) {
    deps.out("Update cancelled. Nothing was changed.");
    return "cancelled";
  }
  const want = `anyone-host ${parseVersionTag(rel.tag)!.join(".")}`;
  const tmp = posix.join(posix.dirname(binaryPath), `.anyone-host.${crypto.randomUUID()}.new`);
  try {
    // Exclusive: a file or symlink planted at the temp name is refused, never written through.
    await deps.sys.writeFile(tmp, bin, 0o755, { exclusive: true }); // fsynced
    const reported = (await run(deps.sys, tmp, ["--version"], { timeoutMs: TIMEOUTS.newBinaryVersion })).trim(); // a timeout throws
    if (reported !== want) {
      throw new UpdateError(`the new binary reports "${sanitizeLogLine(reported.slice(0, 200))}", expected "${want}". Nothing was changed.`);
    }
    await deps.sys.rename(tmp, binaryPath);
    await deps.sys.fsyncDir(posix.dirname(binaryPath));
  } catch (e) {
    await deps.sys.rm(tmp).catch(() => {});
    throw e;
  }
  deps.out(`Updated to ${rel.tag}.`);
  return "updated";
}
