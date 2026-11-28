import { sanitizeLogLine } from "@anyone-tools/common";
import { posix } from "node:path";
import type { Sys } from "../sys";
import { imageHasGps, MAX_IMAGE_BYTES } from "./exif";
import { asSourceChanged, dotAncestor, SYMLINK_RULE, symlinkTargetAllowed, walkSource, type SourceTree, type WalkLimits } from "./walk";

export type FindingKind =
  | "external-resource"
  | "external-link"
  | "external-redirect"
  | "tracker"
  | "gps"
  | "image-unreadable"
  | "dotfile"
  | "git"
  | "symlink-outside"
  | "too-large"
  | "unscannable-tag";

/** "warn" blocks a publish unless --force; "info" is only shown. */
export interface Finding {
  level: "warn" | "info";
  kind: FindingKind;
  file: string;
  detail: string;
}

/** Known analytics and tracking hosts (matched anywhere in HTML and JS, case-insensitive). */
export const TRACKER_DOMAINS = [
  "google-analytics.com",
  "googletagmanager.com",
  "googlesyndication.com",
  "doubleclick.net",
  "connect.facebook.net",
  "facebook.com/tr",
  "static.cloudflareinsights.com",
  "plausible.io",
  "cdn.segment.com",
  "api.segment.io",
  "static.hotjar.com",
  "script.hotjar.com",
  "clarity.ms",
  "mc.yandex.ru",
  "stats.wp.com",
  "scorecardresearch.com",
  "quantserve.com",
  "cdn.mxpnl.com",
  "js.hs-scripts.com",
  "js.hs-analytics.net",
  "snap.licdn.com",
  "analytics.tiktok.com",
  "static.ads-twitter.com",
  "cdn.heapanalytics.com",
  "cdn.amplitude.com",
  "cloud.umami.is",
  "gc.zgo.at",
  "cdn.usefathom.com",
  "simpleanalyticscdn.com",
] as const;

/** Tracker snippets that work without naming a domain (self-hosted copies). */
export const TRACKER_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "gtag()", re: /\bgtag\s*\(/ },
  { name: "fbq()", re: /\bfbq\s*\(/ },
  { name: "Matomo _paq", re: /\b_paq\s*\.\s*push\b/ },
  { name: "matomo.js / piwik.js", re: /\/(?:matomo|piwik)\.(?:js|php)\b/ },
  { name: "Google Analytics ga('create')", re: /\bga\s*\(\s*['"]create['"]/ },
];

const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const HTML_EXT = /\.(?:html?|xhtml|svg)$/i;
const CSS_EXT = /\.css$/i;
const JS_EXT = /\.m?js$/i;
const IMAGE_EXT = /\.(?:jpe?g|png)$/i;
const EXTERNAL_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:"]);

/** Strips C0 controls and spaces at both ends, by hand: /[\x00-\x20]+$/ is quadratic on a long run inside the value. */
function trimControls(v: string): string {
  let start = 0;
  let end = v.length;
  while (start < end && v.charCodeAt(start) <= 0x20) start++;
  while (end > start && v.charCodeAt(end - 1) <= 0x20) end--;
  return v.slice(start, end);
}

/** True for a URL that loads from (or links to) the normal internet rather than a .anyone host. */
export function isExternalUrl(raw: string): boolean {
  // As browsers read a URL: tabs and newlines removed, "\\" taken as "/", outer controls and spaces trimmed.
  const u = trimControls(raw.replace(/[\t\r\n]/g, "").replace(/\\/g, "/"));
  const absolute = u.startsWith("//") ? `http:${u}` : u;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(absolute)?.[1];
  if (!scheme || !EXTERNAL_SCHEMES.has(`${scheme.toLowerCase()}:`)) return false;
  try {
    const host = new URL(absolute).hostname.toLowerCase();
    return !(host === "anyone" || host.endsWith(".anyone"));
  } catch {
    return true; // looks like http(s) but will not parse: report it
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  colon: ":",
  sol: "/",
  bsol: "\\",
  Tab: "\t",
  NewLine: "\n",
};
const ENTITY = /&(?:#(\d{1,10})|#[xX]([0-9a-fA-F]{1,8})|(amp|lt|gt|quot|apos|colon|sol|bsol|Tab|NewLine));?/g;

/** Decodes the entities that can hide a URL's scheme or slashes, with or without the semicolon. */
export function decodeEntities(v: string): string {
  return v.replace(ENTITY, (_, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED_ENTITIES[name]!;
    const cp = dec !== undefined ? Number(dec) : parseInt(hex!, 16);
    return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "�" : String.fromCodePoint(cp);
  });
}

interface HtmlTag {
  /** Lowercased. */
  name: string;
  /** Lowercased names; raw (not yet decoded) values. */
  attrs: [string, string][];
}

const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
const isLetter = (c: string | undefined) => {
  if (c === undefined) return false;
  const k = c.charCodeAt(0) | 0x20; // ASCII lowercase
  return k >= 0x61 && k <= 0x7a;
};

/** How far one candidate tag may run before it is re-read quote-blind, then called unscannable. */
export const TAG_WINDOW = 16 * 1024;
/**
 * Work all candidates may do, per character of the page (plus a fixed 1 Mi): one unit per character
 * parsed and ATTR_COST per attribute collected. Past it, candidates are unscannable (fail closed).
 */
const STEP_BUDGET_PER_CHAR = 8;
const ATTR_COST = 32;

/**
 * indexOf for a needle searched from ever-increasing positions: remembers the last hit (and a miss,
 * which stays a miss), so many searches over one string stay linear in total.
 */
function forwardFinder(html: string, needle: string): (from: number) => number {
  let at = -2;
  return (from) => {
    if (at === -1 || at >= from) return at;
    at = html.indexOf(needle, from);
    return at;
  };
}

/** The first index of `ch` in [from, limit), or -1. Never looks past `limit`. */
function findBefore(html: string, ch: string, from: number, limit: number): number {
  for (let k = from; k < limit; k++) if (html[k] === ch) return k;
  return -1;
}

/**
 * Why a candidate parse stopped: "closed" at its ">"; "limit" at the window's end with the file
 * going on (the tag may continue, so it cannot be checked); "eof" at the end of the file (a browser
 * drops a tag cut off there); "unterminated" at a quote that never closes anywhere in the rest of the
 * file (a browser reads the rest of the file as that value, so no later tag can load).
 */
type StopReason = "closed" | "limit" | "eof" | "unterminated";

/**
 * Parses one candidate tag starting at `start` ("<" plus a letter), entirely inside [start, limit).
 * With `quotes`, a quoted value hides ">" and runs to its closing quote; without, quotes are plain
 * characters (stripped from the ends of values) and the tag ends at the first ">". `lastQuote` is
 * the last index of each quote character in the file, so "unterminated" is an O(1) check.
 */
function parseCandidate(
  html: string,
  start: number,
  limit: number,
  quotes: boolean,
  lastQuote: Record<string, number>,
  cost: { units: number },
): { tag: HtmlTag; stop: StopReason; at: number } {
  const n = html.length;
  let j = start + 1;
  const nameStart = j;
  while (j < limit && !isSpace(html[j]) && html[j] !== "/" && html[j] !== ">") j++;
  const tag: HtmlTag = { name: html.slice(nameStart, j).toLowerCase(), attrs: [] };
  const cut = (at: number) => ({ tag, stop: (limit >= n ? "eof" : "limit") as StopReason, at });
  for (;;) {
    while (j < limit && (isSpace(html[j]) || html[j] === "/")) j++;
    if (j >= limit) return cut(j);
    if (html[j] === ">") return { tag, stop: "closed", at: j + 1 };
    const attrStart = j++; // a first "=" belongs to the name
    while (j < limit && !isSpace(html[j]) && html[j] !== "/" && html[j] !== ">" && html[j] !== "=") j++;
    const attr = html.slice(attrStart, j).toLowerCase();
    while (j < limit && isSpace(html[j])) j++;
    let value = "";
    if (html[j] === "=") {
      j++;
      while (j < limit && isSpace(html[j])) j++;
      const q = html[j];
      if (quotes && (q === '"' || q === "'")) {
        const close = findBefore(html, q, j + 1, limit);
        if (close < 0) return j >= lastQuote[q]! ? { tag, stop: "unterminated", at: limit } : cut(limit);
        value = html.slice(j + 1, close);
        j = close + 1;
      } else {
        const valueStart = j;
        while (j < limit && !isSpace(html[j]) && html[j] !== ">") j++;
        value = html.slice(valueStart, j);
        if (!quotes) value = value.replace(/^["']|["']$/g, "");
      }
    }
    tag.attrs.push([attr, value]);
    cost.units += ATTR_COST;
  }
}

/**
 * Every possible start tag, for finding URLs, with no skip rules a browser's context could defeat.
 * Every "<" followed by an ASCII letter is a candidate, wherever it is (comments, scripts, styles,
 * other tags' values), and each is parsed on its own from its own "<", quote-aware, within a
 * TAG_WINDOW:
 * - closed: its attributes are checked.
 * - limit (the tag runs past the window): unscannable, a warning (fail closed), even when a
 *   quote-blind re-read finds a ">" in the window, since that ">" may sit inside a long value
 *   with a src after it. The blind read's attributes are still checked as extra findings.
 * - unterminated (a quote that never closes before the end of the file): no warning, since a
 *   browser reads the rest of the file as that value and nothing after it can load. The blind
 *   read's attributes are still checked.
 * - eof: dropped, as a browser drops it. Likewise, once no ">" is left in the file, no later tag can
 *   close, and the remaining candidates are skipped in O(1).
 * A candidate with no ">" in its window and neither quote character's last occurrence in it can
 * only stop at the limit, so it is unscannable without being parsed (O(1)). Overlapping
 * candidates only add false positives. Linear: each candidate costs at most two windows, and a
 * global work budget caps the total; once it is spent, every later candidate that could still
 * close is unscannable.
 */
export function possibleTags(html: string): { tags: HtmlTag[]; unscannable: number } {
  const n = html.length;
  const nextGt = forwardFinder(html, ">");
  const lastQuote = { '"': html.lastIndexOf('"'), "'": html.lastIndexOf("'") };
  const budget = STEP_BUDGET_PER_CHAR * n + (1 << 20);
  const cost = { units: 0 };
  const tags: HtmlTag[] = [];
  let unscannable = 0;
  for (let i = html.indexOf("<"); i >= 0; i = html.indexOf("<", i + 1)) {
    if (!isLetter(html[i + 1])) continue;
    const gt = nextGt(i + 1);
    if (gt < 0) break; // no ">" left in the file: no tag from here on can close or load
    const limit = Math.min(n, i + TAG_WINDOW);
    const holdsLast = (q: '"' | "'") => lastQuote[q] >= i && lastQuote[q] < limit;
    if (gt >= limit && !holdsLast('"') && !holdsLast("'")) {
      // No ">" in the window, and no quote in it can be one that never closes: the parse could
      // only stop at the limit. Unscannable, decided in O(1) however many such candidates there are.
      unscannable++;
      continue;
    }
    if (cost.units >= budget) {
      unscannable++;
      continue;
    }
    const aware = parseCandidate(html, i, limit, true, lastQuote, cost);
    cost.units += aware.at - i;
    if (aware.stop === "closed") {
      tags.push(aware.tag);
      continue;
    }
    if (aware.stop === "eof") continue;
    if (aware.stop === "limit") unscannable++;
    if (gt < limit) {
      const blind = parseCandidate(html, i, gt + 1, false, lastQuote, cost);
      cost.units += blind.at - i;
      if (blind.stop === "closed") tags.push(blind.tag);
    }
  }
  return { tags, unscannable };
}

const URL_ATTRS = new Set(["src", "href", "srcset", "imagesrcset", "poster", "data", "action", "formaction", "background", "xlink:href"]);

/** The URL in a meta refresh's content ("5; url='x'"), or null when it only reloads the page. */
function refreshUrl(content: string): string | null {
  const m = /^\s*[\d.]*\s*[;,]?\s*(?:url\s*=\s*)?(.*)$/is.exec(content);
  let url = (m?.[1] ?? "").trim();
  if ((url.startsWith("'") || url.startsWith('"')) && url.length > 0) {
    const q = url[0]!;
    url = url.slice(1);
    const end = url.indexOf(q);
    if (end >= 0) url = url.slice(0, end);
  }
  return url || null;
}

/**
 * URLs in the attributes of every possible tag (possibleTags), entity-decoded and deduplicated by
 * list, attribute and value. <a>/<area> href are navigation ("links"); a meta refresh navigates
 * without a click ("redirects"); everything else loads ("resources"). `unscannable` counts tags
 * too long or malformed to check. Candidates inside scripts, comments or other tags can add false
 * positives; those are warnings the owner can check or --force past, never a hidden load.
 */
export function extractHtmlUrls(html: string): { resources: string[]; links: string[]; redirects: string[]; unscannable: number } {
  const lists = { resources: [] as string[], links: [] as string[], redirects: [] as string[] };
  const seen = new Set<string>();
  const add = (list: keyof typeof lists, attr: string, url: string) => {
    const key = `${list}\0${attr}\0${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    lists[list].push(url);
  };
  const { tags, unscannable } = possibleTags(html);
  for (const { name, attrs } of tags) {
    if (name === "meta") {
      const equiv = attrs.find(([a]) => a === "http-equiv");
      const content = attrs.find(([a]) => a === "content");
      if (equiv && content && decodeEntities(equiv[1]).trim().toLowerCase() === "refresh") {
        const url = refreshUrl(decodeEntities(content[1]));
        if (url) add("redirects", "content", url);
      }
    }
    for (const [attr, raw] of attrs) {
      if (!URL_ATTRS.has(attr)) continue;
      const value = decodeEntities(raw).trim();
      if (!value) continue;
      if (attr === "srcset" || attr === "imagesrcset") {
        for (const part of value.split(",")) {
          const url = part.trim().split(/\s+/)[0];
          if (url) add("resources", attr, url);
        }
      } else if (attr === "href" && (name === "a" || name === "area")) {
        add("links", attr, value);
      } else {
        add("resources", attr, value);
      }
    }
  }
  return { ...lists, unscannable };
}

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"'(]+))\s*\)/gi;
const CSS_IMPORT = /@import\s+(?:"([^"]*)"|'([^']*)')/gi;

/** URLs in CSS url() and @import (in .css files and in <style>/style="" inside HTML). */
export function extractCssUrls(css: string): string[] {
  const found: { at: number; url: string }[] = [];
  for (const m of css.matchAll(CSS_IMPORT)) found.push({ at: m.index!, url: (m[1] ?? m[2] ?? "").trim() });
  for (const m of css.matchAll(CSS_URL)) found.push({ at: m.index!, url: (m[1] ?? m[2] ?? m[3] ?? "").trim() });
  return found
    .sort((a, b) => a.at - b.at)
    .map((f) => f.url)
    .filter(Boolean);
}

function trackerFindings(file: string, text: string): Finding[] {
  const lower = text.toLowerCase();
  const out: Finding[] = [];
  for (const d of TRACKER_DOMAINS) if (lower.includes(d)) out.push({ level: "warn", kind: "tracker", file, detail: d });
  for (const p of TRACKER_PATTERNS) if (p.re.test(text)) out.push({ level: "warn", kind: "tracker", file, detail: p.name });
  return out;
}

function textFindings(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const isHtml = HTML_EXT.test(file);
  const isJs = JS_EXT.test(file);
  if (isHtml) {
    const { resources, links, redirects, unscannable } = extractHtmlUrls(text);
    if (unscannable > 0) {
      out.push({ level: "warn", kind: "unscannable-tag", file, detail: `a tag is too long or malformed to check (${unscannable} found)` });
    }
    for (const url of resources) if (isExternalUrl(url)) out.push({ level: "warn", kind: "external-resource", file, detail: url });
    out.push(...trackerFindings(file, text));
    for (const url of extractCssUrls(text)) if (isExternalUrl(url)) out.push({ level: "warn", kind: "external-resource", file, detail: url });
    for (const url of redirects) if (isExternalUrl(url)) out.push({ level: "warn", kind: "external-redirect", file, detail: url });
    for (const url of links) if (isExternalUrl(url)) out.push({ level: "info", kind: "external-link", file, detail: url });
  } else if (CSS_EXT.test(file)) {
    for (const url of extractCssUrls(text)) if (isExternalUrl(url)) out.push({ level: "warn", kind: "external-resource", file, detail: url });
  } else if (isJs) {
    out.push(...trackerFindings(file, text));
  }
  return out;
}

/**
 * Reads a file the walk listed, never through a symlink at any level (within: the resolved root),
 * and at most `maxBytes`. A file that changed since the walk is a SourceChangedError.
 */
async function readListed(sys: Sys, root: string, rel: string, maxBytes: number): Promise<Uint8Array> {
  try {
    return await sys.readFileNoFollow(posix.join(root, rel), { maxBytes, within: root });
  } catch (e) {
    throw asSourceChanged(e, rel);
  }
}

/**
 * Scans a folder before publishing. Pass `tree` (from walkSource) when the caller already walked
 * it, so the scan and the publish see the same resolved folder and entries; `src` is then unused.
 * Findings are in walk order (sorted paths); per file: resources, trackers, CSS, then links.
 */
export async function scanSite(sys: Sys, src: string, opts: { tree?: SourceTree; limits?: WalkLimits } = {}): Promise<Finding[]> {
  const { root, entries } = opts.tree ?? (await walkSource(sys, src, opts.limits));
  const out: Finding[] = [];
  const reportedDots = new Set<string>();
  for (const e of entries) {
    const dot = dotAncestor(e.rel);
    if (dot) {
      if (!reportedDots.has(dot)) {
        reportedDots.add(dot);
        const isGit = posix.basename(dot) === ".git";
        out.push({
          level: "warn",
          kind: isGit ? "git" : "dotfile",
          file: dot,
          detail: isGit
            ? "a .git folder holds your whole edit history; it is never served, but keep it out of the site folder"
            : "hidden files are never served and often hold private data (passwords, drafts)",
        });
      }
      continue;
    }
    if (e.kind === "symlink") {
      if (!symlinkTargetAllowed(e.target ?? "")) {
        out.push({ level: "warn", kind: "symlink-outside", file: e.rel, detail: `${SYMLINK_RULE} (${e.target}); publish always refuses this` });
      }
      continue;
    }
    if (e.kind !== "file") continue;
    if (IMAGE_EXT.test(e.rel)) {
      if (e.size > MAX_IMAGE_BYTES) {
        out.push({ level: "info", kind: "too-large", file: e.rel, detail: "too large to check for location data" });
        continue;
      }
      const gps = imageHasGps(await readListed(sys, root, e.rel, MAX_IMAGE_BYTES));
      if (gps === "gps") out.push({ level: "warn", kind: "gps", file: e.rel, detail: "has GPS location data: it can show where the photo was taken" });
      else if (gps === "unreadable") out.push({ level: "info", kind: "image-unreadable", file: e.rel, detail: "its metadata could not be read; check it for location data" });
      continue;
    }
    if (HTML_EXT.test(e.rel) || CSS_EXT.test(e.rel) || JS_EXT.test(e.rel)) {
      if (e.size > MAX_TEXT_BYTES) {
        out.push({ level: "info", kind: "too-large", file: e.rel, detail: "too large to scan for external links" });
        continue;
      }
      out.push(...textFindings(e.rel, new TextDecoder().decode(await readListed(sys, root, e.rel, MAX_TEXT_BYTES))));
    }
  }
  return out;
}

export function blockingFindings(findings: Finding[]): Finding[] {
  return findings.filter((f) => f.level === "warn");
}

/** One line per finding, warnings first. File names and URLs are untrusted: sanitised. */
export function formatFindings(findings: Finding[]): string {
  const line = (f: Finding) =>
    f.level === "warn"
      ? `  ! ${sanitizeLogLine(f.file)}: ${sanitizeLogLine(f.detail)}${f.kind === "external-redirect" ? " (sends visitors off the Anyone network without a click)" : ""}`
      : `  i ${sanitizeLogLine(f.file)}: ${sanitizeLogLine(f.detail)}${f.kind === "external-link" ? " (visitors who click it leave the Anyone network)" : ""}`;
  return [...blockingFindings(findings), ...findings.filter((f) => f.level === "info")].map(line).join("\n");
}
