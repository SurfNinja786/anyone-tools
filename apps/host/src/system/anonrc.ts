import { sanitizeLogLine } from "@anyone-tools/common";
import { PATHS } from "../paths";
import { ensureStateDir } from "../state";
import { ExecError, readTextIfExists, run, type Sys, writeFileAtomic } from "../sys";
import { TIMEOUTS } from "./timeouts";

export const BLOCK_BEGIN = "# BEGIN anyone-host";
export const BLOCK_END = "# END anyone-host";

/** The same arguments anon@default.service's ExecStartPre uses. */
export const VERIFY_ARGS = ["--defaults-anonrc", PATHS.anonDefaults, "-f", PATHS.anonrc, "--RunAsDaemon", "0", "--verify-config"];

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

/** The site port in our block (HiddenServicePort 80 127.0.0.1:<port>), or null. */
export function blockPort(text: string): number | null {
  const lines = text.split("\n");
  const span = findBlock(lines);
  if (!span) return null;
  for (const l of lines.slice(span.start, span.end)) {
    const m = /^\s*HiddenServicePort\s+80\s+127\.0\.0\.1:(\d{4,5})\s*$/.exec(l);
    if (m) return Number(m[1]);
  }
  return null;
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
  /** As anon reads it: a quoted value unquoted and unescaped, else without an inline "# comment". */
  value: string;
}

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "'": "'", "\\": "\\" };

/**
 * The text of a quoted value, from the opening quote to the closing unescaped one, unescaped like
 * anon's unescape_string: \n \r \t \" \' \\, \xHH or \XHH, and octal \o, \oo or \ooo up to 255.
 * Null when it is unterminated or has a bad escape; the caller refuses such a line.
 */
function unquote(rest: string): string | null {
  let out = "";
  for (let i = 1; i < rest.length; i++) {
    const c = rest[i]!;
    if (c === '"') return out;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const n = rest[i + 1] ?? "";
    const octal = /^[0-7]{1,3}/.exec(rest.slice(i + 1, i + 4))?.[0];
    if (n in ESCAPES) {
      out += ESCAPES[n];
      i += 1;
    } else if ((n === "x" || n === "X") && /^[0-9a-fA-F]{2}$/.test(rest.slice(i + 2, i + 4))) {
      out += String.fromCharCode(parseInt(rest.slice(i + 2, i + 4), 16));
      i += 3;
    } else if (octal) {
      const v = parseInt(octal, 8);
      if (v > 255) return null;
      out += String.fromCharCode(v);
      i += octal.length;
    } else return null;
  }
  return null;
}

/** Every setting line outside our block. */
function settings(text: string): Setting[] {
  const out: Setting[] = [];
  for (const raw of removeBlock(text).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\S+)\s*(.*)$/.exec(line)!;
    const rest = m[2]!;
    // A quoted value first: a "#" inside the quotes belongs to the value, not a comment.
    const quoted = rest.startsWith('"') ? unquote(rest) : null;
    if (rest.startsWith('"') && quoted === null) {
      // Fail closed: never fall back to the raw text of a value anyone-host cannot read.
      throw new AnonrcError(
        `${PATHS.anonrc} has a quoted value anyone-host can't read (an unterminated quote or a bad escape): ${sanitizeLogLine(line)}. ` +
          `Fix the quotes on that line, then run setup again.`,
      );
    }
    const hash = rest.indexOf("#");
    const value = quoted ?? (hash < 0 ? rest : rest.slice(0, hash)).trim();
    out.push({ line, key: m[1]!.toLowerCase().replace(/^[+/]/, ""), value });
  }
  return out;
}

/**
 * Non-comment lines outside our block that end in a backslash. anon joins them with the next line
 * (dropping comment lines in between), which this parser does not model, so they are refused.
 */
export function findContinuations(text: string): string[] {
  return removeBlock(text)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && l.endsWith("\\"));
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
  const continued = findContinuations(text);
  if (continued.length > 0) {
    throw new AnonrcError(
      `${PATHS.anonrc} has ${continued.map(sanitizeLogLine).join("; ")}. anyone-host can't check line continuations in anonrc; ` +
        `join the line and run setup again.`,
    );
  }
  const includes = findIncludes(text);
  if (includes.length > 0) {
    throw new AnonrcError(
      `${PATHS.anonrc} has ${includes.map(sanitizeLogLine).join("; ")}. anyone-host can't check included files for relay settings. ` +
        `Remove the %include or move those settings into anonrc, then run setup again.`,
    );
  }
  const relay = findRelaySettings(text);
  if (relay.length > 0) {
    throw new AnonrcError(
      `${PATHS.anonrc} has relay settings (${relay.map(sanitizeLogLine).join("; ")}). A hidden service on a relay machine can be linked ` +
        `to the relay's public IP, so anyone-host only runs next to a client-only anon. Remove these lines, or use another machine.`,
    );
  }
  const open = findNonAnonymousSettings(text);
  if (open.length > 0) {
    throw new AnonrcError(
      `${PATHS.anonrc} has ${open.map(sanitizeLogLine).join("; ")}. That makes hidden services non-anonymous: it would reveal this server's ` +
        `location (its IP address). Remove these lines, then run setup again.`,
    );
  }
}

/**
 * anon reads options after "# END anyone-host" as part of the last HiddenServiceDir before them,
 * which is ours: HiddenService* lines there (other than a new HiddenServiceDir) configured our site.
 */
function linesAfterBlockWarning(text: string): string[] {
  const lines = text.split("\n");
  const span = findBlock(lines);
  if (!span) return [];
  const first = lines.slice(span.end + 1).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
  if (!first) return [];
  const key = (first.split(/\s+/)[0] ?? "").toLowerCase().replace(/^[+/]/, "");
  if (!key.startsWith("hiddenservice") || key === "hiddenservicedir") return [];
  return [
    `"${sanitizeLogLine(first)}" came right after the anyone-host block in ${PATHS.anonrc}, so anon applied it to the anyone-host hidden service. ` +
      `The block is now at the end of the file; check that this line still belongs to the HiddenServiceDir above it.`,
  ];
}

async function otherInstancesWarning(sys: Sys): Promise<string[]> {
  if ((await sys.stat(PATHS.anonInstancesDir))?.type !== "dir") return [];
  if ((await sys.readdir(PATHS.anonInstancesDir)).length === 0) return [];
  return [`another anon instance is configured; anyone-host only checks ${PATHS.anonrc}`];
}

/**
 * Adds or refreshes our block. The original is backed up once to PATHS.anonrcBackup; a config
 * anon rejects is replaced by the previous content before the error is thrown.
 */
export async function applyAnonrc(sys: Sys, port: number): Promise<AnonrcChange> {
  const previous = await readTextIfExists(sys, PATHS.anonrc);
  const current = previous ?? "";
  refuseUnsafe(current);
  const warnings = [...(await otherInstancesWarning(sys)), ...linesAfterBlockWarning(current)];
  const next = mergeAnonrc(current, port);
  if (next === current) return { changed: false, previous, warnings };
  if (previous !== null) {
    // A config anon already rejects is the owner's to fix; ours would only be blamed for it.
    try {
      await verify(sys);
    } catch (e) {
      if (!(e instanceof ExecError)) throw e;
      const what = e.timedOut ? "anon could not check your existing anonrc" : "your existing anonrc already has an error";
      throw new AnonrcError(`${what}: ${e.message}; fix it first. Nothing was changed.`);
    }
    if (!(await sys.exists(PATHS.anonrcBackup))) {
      await ensureStateDir(sys);
      await writeFileAtomic(sys, PATHS.anonrcBackup, previous, 0o600); // atomic: never half-written
    }
  }
  await sys.mkdir("/etc/anon", 0o755);
  await writeAnonrc(sys, next);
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

/**
 * Replaces anonrc atomically, keeping the existing file's mode, owner and group (the package may
 * make it group-readable for debian-anon only). A new file is 0644 root:root.
 */
async function writeAnonrc(sys: Sys, text: string): Promise<void> {
  const st = await sys.stat(PATHS.anonrc);
  if (st?.type === "file") await writeFileAtomic(sys, PATHS.anonrc, text, st.mode, { owner: { uid: st.uid, gid: st.gid } });
  else await writeFileAtomic(sys, PATHS.anonrc, text, 0o644);
}

/** Puts back exactly what was there before (null: remove the file). */
export async function restoreAnonrc(sys: Sys, previous: string | null): Promise<void> {
  if (previous === null) await sys.rm(PATHS.anonrc);
  else await writeAnonrc(sys, previous);
}

/**
 * Removes our block (uninstall). Returns false when there was nothing to remove. Throws
 * AnonrcError when anon rejects what is left; the caller must then not restart anon.
 */
export async function unapplyAnonrc(sys: Sys): Promise<boolean> {
  const text = await readTextIfExists(sys, PATHS.anonrc);
  if (text === null || !hasBlock(text)) return false;
  await writeAnonrc(sys, removeBlock(text));
  if (!(await sys.exists(PATHS.anonBin))) return true; // anon is gone: nothing to check with
  try {
    await verify(sys);
  } catch (e) {
    if (!(e instanceof ExecError)) throw e;
    throw new AnonrcError(
      `your block was removed, but anon reports another problem in anonrc: ${e.message}; anon was not restarted`,
    );
  }
  return true;
}
