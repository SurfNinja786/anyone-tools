import { PATHS } from "../paths";
import { ExecError, readTextIfExists, run, type Sys, writeFileAtomic } from "../sys";
import { TIMEOUTS } from "./timeouts";

export const BLOCK_BEGIN = "# BEGIN anyone-host";
export const BLOCK_END = "# END anyone-host";

/** The same arguments anon@default.service's ExecStartPre uses. */
export const VERIFY_ARGS = ["--defaults-anonrc", PATHS.anonDefaults, "-f", PATHS.anonrc, "--verify-config"];

export class AnonrcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnonrcError";
  }
}

/**
 * The only lines anyone-host adds to anon's config. No SocksPort (the package defaults already
 * bind 127.0.0.1:9050), no ORPort, no exit settings: this machine stays a client.
 */
export function anonrcBlock(port: number): string {
  return (
    `${BLOCK_BEGIN}\n` +
    `# Managed by anyone-host; setup rewrites this block. Your .anyone site's hidden service.\n` +
    `# The keys in this folder ARE the address: back them up with "anyone-host backup-keys".\n` +
    `HiddenServiceDir ${PATHS.hsDir}/\n` +
    `HiddenServicePort 80 127.0.0.1:${port}\n` +
    `${BLOCK_END}\n`
  );
}

const marker = (line: string) => line.replace(/\r$/, "").trim();

/** Line indexes of the block, or null. Throws on unbalanced or repeated markers. */
function findBlock(lines: string[]): { start: number; end: number } | null {
  const begins = lines.flatMap((l, i) => (marker(l) === BLOCK_BEGIN ? [i] : []));
  const ends = lines.flatMap((l, i) => (marker(l) === BLOCK_END ? [i] : []));
  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length !== 1 || ends.length !== 1 || ends[0]! < begins[0]!) {
    throw new AnonrcError(
      `${PATHS.anonrc} has a damaged anyone-host block (a "${BLOCK_BEGIN}" or "${BLOCK_END}" line is missing or repeated). ` +
        `Fix it by hand, or restore ${PATHS.anonrcBackup}.`,
    );
  }
  return { start: begins[0]!, end: ends[0]! };
}

export function hasBlock(text: string): boolean {
  return findBlock(text.split("\n")) !== null;
}

/** The file without our block, trailing blank lines trimmed, ending in one newline (or empty). */
export function removeBlock(text: string): string {
  const lines = text.split("\n");
  const span = findBlock(lines);
  const kept = span ? [...lines.slice(0, span.start), ...lines.slice(span.end + 1)] : lines;
  const body = kept.join("\n").replace(/\n+$/, "");
  return body ? `${body}\n` : "";
}

/** Existing content, untouched apart from our old block, then a blank line and the new block. */
export function mergeAnonrc(text: string, port: number): string {
  const rest = removeBlock(text);
  return rest ? `${rest}\n${anonrcBlock(port)}` : anonrcBlock(port);
}

interface Setting {
  /** The original line, trimmed. */
  line: string;
  /** Lowercased, with a leading "+" (append) or "/" (clear) removed. "%include" stays as is. */
  key: string;
  /** Without an inline "# comment", trimmed. */
  value: string;
}

/** Every setting line outside our block. */
function settings(text: string): Setting[] {
  const out: Setting[] = [];
  for (const raw of removeBlock(text).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [key = "", ...rest] = line.split(/\s+/);
    const hash = rest.join(" ").indexOf("#");
    const value = (hash < 0 ? rest.join(" ") : rest.join(" ").slice(0, hash)).trim();
    out.push({ line, key: key.toLowerCase().replace(/^[+/]/, ""), value });
  }
  return out;
}

/** Lines outside our block that would make this machine a relay, bridge or exit. */
export function findRelaySettings(text: string): string[] {
  return settings(text)
    .filter(({ key: k, value }) => {
      if (k === "orport" || k === "dirport") return value !== "0";
      if (k === "exitrelay" || k === "bridgerelay") return value === "1";
      if (k === "exitpolicy") return /\baccept/i.test(value);
      return false;
    })
    .map((s) => s.line);
}

/** Lines outside our block that make hidden services non-anonymous (one-hop, server location known). */
export function findNonAnonymousSettings(text: string): string[] {
  return settings(text)
    .filter((s) => (s.key === "hiddenservicenonanonymousmode" || s.key === "hiddenservicesinglehopmode") && s.value === "1")
    .map((s) => s.line);
}

/** %include lines outside our block: the included files are not checked, so they are refused. */
export function findIncludes(text: string): string[] {
  return settings(text)
    .filter((s) => s.key === "%include")
    .map((s) => s.line);
}

async function verify(sys: Sys): Promise<void> {
  await run(sys, PATHS.anonBin, VERIFY_ARGS, { timeoutMs: TIMEOUTS.verifyConfig });
}

export interface AnonrcChange {
  changed: boolean;
  /** The content before this run (null: there was no file), for rollback. */
  previous: string | null;
  /** Things the owner should know; the change went ahead. */
  warnings: string[];
}

/** Throws on anything that must not run next to our hidden service. */
function refuseUnsafe(text: string): void {
  const includes = findIncludes(text);
  if (includes.length > 0) {
    throw new AnonrcError(
      `${PATHS.anonrc} has ${includes.join("; ")}. anyone-host can't check included files for relay settings. ` +
        `Remove the %include or move those settings into anonrc, then run setup again.`,
    );
  }
  const relay = findRelaySettings(text);
  if (relay.length > 0) {
    throw new AnonrcError(
      `${PATHS.anonrc} has relay settings (${relay.join("; ")}). A hidden service on a relay machine can be linked ` +
        `to the relay's public IP, so anyone-host only runs next to a client-only anon. Remove these lines, or use another machine.`,
    );
  }
  const open = findNonAnonymousSettings(text);
  if (open.length > 0) {
    throw new AnonrcError(
      `${PATHS.anonrc} has ${open.join("; ")}. That makes hidden services non-anonymous: it would reveal this server's ` +
        `location (its IP address). Remove these lines, then run setup again.`,
    );
  }
}

async function otherInstancesWarning(sys: Sys): Promise<string[]> {
  if ((await sys.stat(PATHS.anonInstancesDir))?.type !== "dir") return [];
  if ((await sys.readdir(PATHS.anonInstancesDir)).length === 0) return [];
  return [`another anon instance is configured; anyone-host only checks ${PATHS.anonrc}`];
}

/**
 * Adds or refreshes our block. The original is backed up once to anonrc.anyone-host.bak; a config
 * anon rejects is replaced by the previous content before the error is thrown.
 */
export async function applyAnonrc(sys: Sys, port: number): Promise<AnonrcChange> {
  const previous = await readTextIfExists(sys, PATHS.anonrc);
  const current = previous ?? "";
  refuseUnsafe(current);
  const warnings = await otherInstancesWarning(sys);
  const next = mergeAnonrc(current, port);
  if (next === current) return { changed: false, previous, warnings };
  if (previous !== null && !(await sys.exists(PATHS.anonrcBackup))) {
    await sys.writeFile(PATHS.anonrcBackup, previous, 0o644);
  }
  await sys.mkdir("/etc/anon", 0o755);
  await writeFileAtomic(sys, PATHS.anonrc, next, 0o644);
  try {
    await verify(sys);
  } catch (e) {
    await restoreAnonrc(sys, previous);
    const why = e instanceof ExecError ? e.message : String(e);
    const what = e instanceof ExecError && e.timedOut ? "anon could not check the new config" : "anon rejected the new config";
    throw new AnonrcError(`${what}: ${why}. Your previous config was put back.`);
  }
  return { changed: true, previous, warnings };
}

/** Puts back exactly what was there before (null: remove the file). */
export async function restoreAnonrc(sys: Sys, previous: string | null): Promise<void> {
  if (previous === null) await sys.rm(PATHS.anonrc);
  else await writeFileAtomic(sys, PATHS.anonrc, previous, 0o644);
}

/** Removes our block (uninstall). Returns false when there was nothing to remove. */
export async function unapplyAnonrc(sys: Sys): Promise<boolean> {
  const text = await readTextIfExists(sys, PATHS.anonrc);
  if (text === null || !hasBlock(text)) return false;
  await writeFileAtomic(sys, PATHS.anonrc, removeBlock(text), 0o644);
  await verify(sys);
  return true;
}
