import { sanitizeLogLine } from "@anyone-tools/common";
import { posix } from "node:path";
import { constants as zlibConstants, gunzipSync } from "node:zlib";
import type { Sys } from "../sys";
import { IMAGE_NAME, imageHasGps, MAX_IMAGE_BYTES } from "./exif";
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
  | "unscannable-tag"
  | "external-url-in-text"
  | "secret-key"
  | "private-file"
  | "archive-unchecked";

/**
 * The fixed texts of the findings, as `publish` prints them. docs/host/first-site.md quotes each
 * one (apps/host/test/docs.test.ts keeps them in step).
 */
export const FINDING_TEXT = {
  secretKey:
    "looks like a hidden-service key (or a backup of one): anyone who has it can take over that address; publish always refuses this",
  unscannableTag: "a tag is too long or malformed to check",
  git: "a .git folder holds your whole edit history; it is never served, but keep it out of the site folder",
  dotfile: "hidden files are never served and often hold private data (passwords, drafts)",
  privateFile: "this file is private on disk",
  privateFileTail: "publishing makes it public",
  archiveUnchecked: "could not check this archive for keys",
  imageTooLarge: "too large to check for location data; remove its metadata or make it smaller, then publish again",
  gps: "has GPS location data: it can show where the photo was taken",
  imageUnreadable: "its metadata could not be read; check it for location data",
  textTooLarge: "too large to scan for external links; check it by hand",
  resourceNote: "loads from outside the Anyone network",
  trackerNote: "known tracker",
  redirectNote: "sends visitors off the Anyone network without a click",
  textUrlNote: "an outside address appears in this file; check that nothing loads from it",
  linkNote: "visitors who click it leave the Anyone network",
  sweepTooMany: "addresses; not all were checked",
} as const;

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
const HTML_EXT = /\.(?:s?html?|xhtml|svg|xml|xsl|mml)$/i;
/** XML-family files, where any namespaced *:href is a link (xlink:href, or another prefix bound to XLink). */
const XML_EXT = /\.(?:xml|xsl|svg|xhtml)$/i;
const CSS_EXT = /\.css$/i;
const JS_EXT = /\.m?js$/i;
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

/** Every named character reference whose value is ASCII punctuation, plus the ones that hide a URL. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  AMP: "&",
  lt: "<",
  LT: "<",
  gt: ">",
  GT: ">",
  quot: '"',
  QUOT: '"',
  apos: "'",
  colon: ":",
  sol: "/",
  bsol: "\\",
  Tab: "\t",
  NewLine: "\n",
  comma: ",",
  semi: ";",
  equals: "=",
  period: ".",
  lpar: "(",
  rpar: ")",
  quest: "?",
  num: "#",
  excl: "!",
  commat: "@",
  plus: "+",
  ast: "*",
  lowbar: "_",
  dollar: "$",
  percnt: "%",
  lsqb: "[",
  lbrack: "[",
  rsqb: "]",
  rbrack: "]",
  lcub: "{",
  lbrace: "{",
  rcub: "}",
  rbrace: "}",
  verbar: "|",
  vert: "|",
  Hat: "^",
  grave: "`",
};
/** Longest names first, so "&verbar" is not read as "&vert" + "bar". Numeric references take any number of digits. */
const ENTITY = new RegExp(
  `&(?:#(\\d+)|#[xX]([0-9a-fA-F]+)|(${Object.keys(NAMED_ENTITIES)
    .sort((a, b) => b.length - a.length)
    .join("|")}));?`,
  "g",
);

/** Decodes the entities that can hide a URL's scheme or slashes, with or without the semicolon. */
export function decodeEntities(v: string): string {
  return v.replace(ENTITY, (_, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED_ENTITIES[name]!;
    const cp = dec !== undefined ? Number(dec) : parseInt(hex!, 16); // huge values become large numbers or Infinity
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

/**
 * How much tag text outside quoted values one candidate may have (counted from its start, and again
 * after each quoted value) before it is re-read quote-blind, then called unscannable. Quoted values
 * themselves may be any length, within the work budget.
 */
export const TAG_WINDOW = 16 * 1024;
/**
 * Work all candidates may do, per character of the page (plus a fixed 1 Mi): one unit per character
 * parsed and ATTR_COST per attribute collected. Past it, candidates are unscannable (fail closed).
 */
const STEP_BUDGET_PER_CHAR = 8;
const ATTR_COST = 32;

/** The shared work budget for one page, srcdoc documents inside it included. */
interface Work {
  cost: { units: number };
  budget: number;
}
const newWork = (n: number): Work => ({ cost: { units: 0 }, budget: STEP_BUDGET_PER_CHAR * n + (1 << 20) });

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
  windowEnd: number,
  quotes: boolean,
  lastQuote: Record<string, number>,
  cost: { units: number },
): { tag: HtmlTag; stop: StopReason; at: number } {
  const n = html.length;
  let limit = windowEnd;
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
        // A quoted value runs to its closing quote even past the window (a long data: URI is
        // ordinary); the window then restarts after it. A quote that never closes is "unterminated".
        if (j >= lastQuote[q]!) return { tag, stop: "unterminated", at: Math.max(limit, j) };
        const close = html.indexOf(q, j + 1);
        value = html.slice(j + 1, close);
        j = close + 1;
        if (quotes && limit < n) limit = Math.min(n, Math.max(limit, j + TAG_WINDOW));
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
 * A candidate with no ">" and no quote in its window can only stop at the limit, so it is
 * unscannable without being parsed (O(1)). Overlapping
 * candidates only add false positives. Linear: each candidate costs at most two windows, and a
 * global work budget caps the total; once it is spent, every later candidate that could still
 * close is unscannable.
 */
export function possibleTags(html: string, work?: Work): { tags: HtmlTag[]; unscannable: number } {
  const n = html.length;
  const nextGt = forwardFinder(html, ">");
  const nextDq = forwardFinder(html, '"');
  const nextSq = forwardFinder(html, "'");
  const lastQuote = { '"': html.lastIndexOf('"'), "'": html.lastIndexOf("'") };
  const w = work ?? newWork(n);
  const { cost, budget } = w;
  const tags: HtmlTag[] = [];
  let unscannable = 0;
  for (let i = html.indexOf("<"); i >= 0; i = html.indexOf("<", i + 1)) {
    if (!isLetter(html[i + 1])) continue;
    const gt = nextGt(i + 1);
    if (gt < 0) break; // no ">" left in the file: no tag from here on can close or load
    const limit = Math.min(n, i + TAG_WINDOW);
    const outside = (k: number) => k < 0 || k >= limit;
    if (gt >= limit && outside(nextDq(i)) && outside(nextSq(i))) {
      // No ">" and no quote in the window, so nothing can carry the parse past it: it could only
      // stop at the limit. Unscannable, decided in O(1) however many such candidates there are.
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

const URL_ATTRS = new Set(["src", "href", "srcset", "imagesrcset", "poster", "data", "action", "formaction", "background", "xlink:href", "ping"]);
/** srcdoc documents inside srcdoc documents are followed this many levels deep. */
const MAX_SRCDOC_DEPTH = 3;
const XML_STYLESHEET_HREF = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)')/;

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

export interface HtmlScanOptions {
  /** XML-family files: any attribute ending in ":href" is a URL. */
  anyHref?: boolean;
  /** Internal: srcdoc nesting depth and the page's shared work budget. */
  depth?: number;
  work?: Work;
}

/**
 * URLs in the attributes of every possible tag (possibleTags), entity-decoded and deduplicated by
 * list, attribute and value. <a>/<area> href are navigation ("links"); a meta refresh navigates
 * without a click ("redirects"); everything else loads ("resources"), including <?xml-stylesheet
 * href?> and, decoded and scanned in turn (MAX_SRCDOC_DEPTH levels, same budget), srcdoc documents
 * with their CSS. `unscannable` counts tags too long or malformed to check, an unclosed
 * xml-stylesheet, and any <!ENTITY (entity expansion is not modelled). Candidates inside scripts,
 * comments or other tags can add false positives; those are warnings, never a hidden load.
 */
export function extractHtmlUrls(
  html: string,
  opts: HtmlScanOptions = {},
): { resources: string[]; links: string[]; redirects: string[]; unscannable: number } {
  const depth = opts.depth ?? 0;
  const work = opts.work ?? newWork(html.length);
  const lists = { resources: [] as string[], links: [] as string[], redirects: [] as string[] };
  const seen = new Set<string>();
  const add = (list: keyof typeof lists, attr: string, url: string) => {
    const key = `${list}\0${attr}\0${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    lists[list].push(url);
  };
  const { tags, unscannable: tagsUnscannable } = possibleTags(html, work);
  let unscannable = tagsUnscannable;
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
      if (attr === "srcdoc" && depth < MAX_SRCDOC_DEPTH) {
        const inner = decodeEntities(raw);
        const r = extractHtmlUrls(inner, { anyHref: opts.anyHref, depth: depth + 1, work });
        for (const url of r.resources) add("resources", "srcdoc", url);
        for (const url of htmlCssUrls(inner)) add("resources", "srcdoc", url);
        for (const url of r.links) add("links", "srcdoc", url);
        for (const url of r.redirects) add("redirects", "srcdoc", url);
        unscannable += r.unscannable;
        continue;
      }
      if (!URL_ATTRS.has(attr) && !(opts.anyHref && attr.endsWith(":href"))) continue;
      const value = decodeEntities(raw).trim();
      if (!value) continue;
      if (attr === "srcset" || attr === "imagesrcset") {
        for (const part of value.split(",")) {
          const url = part.trim().split(/\s+/)[0];
          if (url) add("resources", attr, url);
        }
      } else if (attr === "ping") {
        for (const url of value.split(/\s+/)) if (url) add("resources", attr, url);
      } else if (attr === "href" && (name === "a" || name === "area")) {
        add("links", attr, value);
      } else {
        add("resources", attr, value);
      }
    }
  }
  // <?xml-stylesheet href="..."?> (a processing instruction, not a tag). Each is read once.
  const piEnd = forwardFinder(html, "?>");
  for (let at = html.indexOf("<?xml-stylesheet"); at >= 0; ) {
    const end = piEnd(at);
    if (end < 0) {
      unscannable++;
      break;
    }
    const m = XML_STYLESHEET_HREF.exec(html.slice(at + "<?xml-stylesheet".length, end));
    const url = m ? decodeEntities(m[1] ?? m[2] ?? "").trim() : "";
    if (url) add("resources", "xml-stylesheet", url);
    at = html.indexOf("<?xml-stylesheet", end + 2);
  }
  if (depth === 0 && /<!ENTITY/i.test(html)) unscannable++;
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

/** CSS URLs in a page: the raw text and its entity-decoded form (style="url(&quot;...&quot;)"), merged in order. */
export function htmlCssUrls(html: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const url of [...extractCssUrls(html), ...extractCssUrls(decodeEntities(html))]) {
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

const CSS_ESCAPE = /\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|([^0-9a-fA-F]))/g;

/** CSS escapes undone: "\" + 1-6 hex digits (and one optional whitespace) is that code point, "\" + any other character is it. */
export function cssUnescape(css: string): string {
  return css.replace(CSS_ESCAPE, (_, hex: string | undefined, ch: string | undefined) => {
    if (ch !== undefined) return ch;
    const cp = parseInt(hex!, 16);
    return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "�" : String.fromCodePoint(cp);
  });
}

/** Distinct candidates one file's sweep may evaluate (each costs a URL parse); past it, a warning. */
const MAX_SWEEP_CANDIDATES = 20_000;
const isSlashCode = (c: number) => c === 0x2f || c === 0x5c;
const isAlnumCode = (c: number) => (c >= 0x30 && c <= 0x39) || ((c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a);
const isSchemeCode = (c: number) => isAlnumCode(c) || c === 0x2b || c === 0x2d || c === 0x2e;
/** Authority characters: host, userinfo, port, IPv6 brackets. */
const isAuthorityCode = (c: number) => isAlnumCode(c) || ".-_~%@:[]".includes(String.fromCharCode(c));
/** A path, query or fragment ends at whitespace, a quote, a backtick, an angle bracket or a parenthesis. */
const isPathStopCode = (c: number) => c <= 0x20 || "\"'`<>()".includes(String.fromCharCode(c));

interface SweepState {
  seen: Set<string>;
  truncated: boolean;
}

/**
 * Absolute outside addresses anywhere in `text`, as written: an optional "scheme:", then "//" or
 * "\\" (any run of slashes and backslashes), a host with a dot (or [IPv6]), and a path up to a
 * delimiter. Hand-written and linear: each slash run is visited once, the scheme lookback is at
 * most 32 characters, the authority at most 256, and a path stops before the next "//".
 */
function sweepText(text: string, state: SweepState): string[] {
  const out: string[] = [];
  const n = text.length;
  for (let p = 0; p < n - 1; p++) {
    if (!isSlashCode(text.charCodeAt(p)) || !isSlashCode(text.charCodeAt(p + 1))) continue;
    let h = p + 2;
    while (h < n && isSlashCode(text.charCodeAt(h))) h++;
    let a = h;
    while (a < n && a - h < 256 && isAuthorityCode(text.charCodeAt(a))) a++;
    const authority = text.slice(h, a);
    const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "");
    let e = a;
    if (host.length > 0 && !host.startsWith(".") && (host.includes(".") || host.startsWith("["))) {
      while (e < n && e - a < 2048 && !isPathStopCode(text.charCodeAt(e))) {
        if (isSlashCode(text.charCodeAt(e)) && e + 1 < n && isSlashCode(text.charCodeAt(e + 1))) break;
        e++;
      }
      let start = p;
      if (p > 0 && text[p - 1] === ":") {
        let q = p - 1;
        while (q > 0 && p - 1 - q < 32 && isSchemeCode(text.charCodeAt(q - 1))) q--;
        while (q < p - 1 && !isAlnumCode(text.charCodeAt(q))) q++;
        while (q < p - 1 && text.charCodeAt(q) >= 0x30 && text.charCodeAt(q) <= 0x39) q++; // a scheme starts with a letter
        start = q; // with an empty scheme this keeps the ":", which is not an outside address
      }
      const candidate = text.slice(start, e);
      if (!state.seen.has(candidate)) {
        if (state.seen.size >= MAX_SWEEP_CANDIDATES) state.truncated = true;
        else {
          state.seen.add(candidate);
          if (isExternalUrl(candidate)) out.push(candidate);
        }
      }
    }
    p = Math.max(h, e) - 1;
  }
  return out;
}

/** Outside addresses written anywhere in `text` (see sweepText). */
export function findTextUrls(text: string): string[] {
  return sweepText(text, { seen: new Set(), truncated: false });
}

/**
 * Host and path, normalised as isExternalUrl reads a URL: what the sweep compares. Entities are
 * decoded and the value cut at a quote, angle bracket or space, so "x.png&quot;" in the raw text
 * matches the x.png the structured scan read from the decoded attribute.
 */
function urlKey(raw: string): string {
  const decoded = decodeEntities(raw);
  const stop = decoded.search(/["'<>\s]/);
  const cut = stop < 0 ? decoded : decoded.slice(0, stop);
  const u = trimControls(cut.replace(/\\/g, "/"));
  try {
    const url = new URL(u.startsWith("//") ? `http:${u}` : u);
    return `${url.hostname.toLowerCase()}${url.pathname}`;
  } catch {
    return u.toLowerCase();
  }
}

/**
 * The backstop: every outside address in the raw text, the entity-decoded text and (CSS and
 * HTML) the CSS-unescaped text that the structured scan did not already report as a resource,
 * link or redirect is a warning. Prose that mentions an address is a false positive to --force.
 */
function sweepFindings(file: string, text: string, reported: string[], css: boolean): Finding[] {
  const known = new Set(reported.map(urlKey));
  const state: SweepState = { seen: new Set(), truncated: false };
  const out: Finding[] = [];
  const views = [text, decodeEntities(text), ...(css ? [cssUnescape(text)] : [])];
  for (const view of views) {
    for (const url of sweepText(view, state)) {
      const key = urlKey(url);
      if (known.has(key)) continue;
      known.add(key);
      out.push({ level: "warn", kind: "external-url-in-text", file, detail: url });
    }
  }
  if (state.truncated) {
    out.push({ level: "warn", kind: "external-url-in-text", file, detail: `more than ${MAX_SWEEP_CANDIDATES} ${FINDING_TEXT.sweepTooMany}` });
  }
  return out;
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
  const external = (kind: FindingKind, urls: string[], level: Finding["level"] = "warn") => {
    for (const url of urls) if (isExternalUrl(url)) out.push({ level, kind, file, detail: url });
  };
  if (HTML_EXT.test(file)) {
    const { resources, links, redirects, unscannable } = extractHtmlUrls(text, { anyHref: XML_EXT.test(file) });
    const css = htmlCssUrls(text);
    if (unscannable > 0) {
      out.push({ level: "warn", kind: "unscannable-tag", file, detail: `${FINDING_TEXT.unscannableTag} (${unscannable} found)` });
    }
    external("external-resource", resources);
    out.push(...trackerFindings(file, text));
    external("external-resource", css);
    external("external-redirect", redirects);
    external("external-link", links, "info");
    out.push(...sweepFindings(file, text, [...resources, ...css, ...redirects, ...links], true));
  } else if (CSS_EXT.test(file)) {
    const css = extractCssUrls(text);
    external("external-resource", css);
    out.push(...sweepFindings(file, text, css, true));
  } else if (JS_EXT.test(file)) {
    out.push(...trackerFindings(file, text));
    out.push(...sweepFindings(file, text, [], false));
  }
  return out;
}

/** UTF-16 with a byte order mark (FF FE little-endian, FE FF big-endian), else UTF-8 (its BOM is dropped). */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return new TextDecoder().decode(bytes);
}

/** The hidden-service secret key's file name in anon's (and Tor's) key folder. */
const HS_SECRET_KEY_NAME = "hs_ed25519_secret_key";
/** Every file up to this size is checked for key content (a key file is 96 bytes; a key tar about 10 KiB). */
const KEY_SCAN_BYTES = 64 * 1024;
/** Archives are checked up to MAX_TEXT_BYTES, whatever their size limit as small files. */
const ARCHIVE_EXT = /\.(?:tar|gz|tgz)$/i;
/** The exact 32-byte headers of anon's (Tor's) ed25519 key files; a text that only mentions them does not match. */
const SECRET_KEY_HEADER = new TextEncoder().encode("== ed25519v1-secret: type0 ==\0\0\0");
const PUBLIC_KEY_HEADER = new TextEncoder().encode("== ed25519v1-public: type0 ==\0\0\0");
const KEY_PREFIXES = [SECRET_KEY_HEADER, PUBLIC_KEY_HEADER];
/** gzip: only this much compressed input is inflated, to at most GUNZIP_MAX_OUT bytes. */
const GUNZIP_HEAD = 256 * 1024;
const GUNZIP_MAX_OUT = 1 << 20;
/** Total gzip output per scan; once it would be passed, every further archive is unchecked. */
export const GUNZIP_SCAN_BUDGET = 32 << 20;

/** Inflated bytes so far in one scan (B8). */
export interface InflateBudget {
  used: number;
}

/**
 * "key" for a key file or an archive holding one; "unchecked" for gzip data that could not be
 * fully checked within the bounds (a bomb, input beyond the inflated head, corrupt data, or the
 * scan's inflate budget spent): never treated as clean. gzip is recognised by its magic bytes
 * (1f 8b), whatever the file's name.
 */
export function keyCheck(b: Uint8Array, budget: InflateBudget = { used: 0 }): "key" | "unchecked" | null {
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) {
    if (budget.used + GUNZIP_MAX_OUT > GUNZIP_SCAN_BUDGET) return "unchecked";
    let inflated: Uint8Array;
    try {
      inflated = gunzipSync(b.subarray(0, GUNZIP_HEAD), { maxOutputLength: GUNZIP_MAX_OUT, finishFlush: zlibConstants.Z_SYNC_FLUSH });
    } catch {
      budget.used += GUNZIP_MAX_OUT;
      return "unchecked"; // RangeError (over the output cap) or Z_DATA_ERROR
    }
    budget.used += inflated.length;
    if (looksLikeKey(inflated)) return "key";
    return b.length > GUNZIP_HEAD ? "unchecked" : null; // the rest of the archive was never looked at
  }
  return looksLikeKey(b) ? "key" : null;
}

function secretKeyFinding(rel: string): Finding {
  return {
    level: "warn",
    kind: "secret-key",
    file: rel,
    detail: FINDING_TEXT.secretKey,
  };
}

const startsWith = (b: Uint8Array, prefix: Uint8Array, at = 0) => b.length >= at + prefix.length && prefix.every((c, i) => b[at + i] === c);

/** A C string field of a tar header. */
function tarField(h: Uint8Array, at: number, len: number): string {
  const f = h.subarray(at, at + len);
  const end = f.indexOf(0);
  return new TextDecoder("latin1").decode(end < 0 ? f : f.subarray(0, end));
}

/**
 * True for an anon/Tor key file (by its exact 32-byte "== ed25519v1-secret: type0 ==" or "-public"
 * header), any bytes that contain the secret header anywhere (pax, cpio, a stored zip, a key at an offset), or a tar whose
 * headers name hs_ed25519_secret_key (ustar name and prefix fields, and GNU long names). Bounded by
 * the bytes given: one step per 512-byte header, data blocks skipped.
 */
export function looksLikeKey(b: Uint8Array): boolean {
  if (KEY_PREFIXES.some((p) => startsWith(b, p))) return true;
  if (Buffer.from(b.buffer, b.byteOffset, b.byteLength).indexOf(SECRET_KEY_HEADER) >= 0) return true;
  for (let off = 0; off + 512 <= b.length; ) {
    const h = b.subarray(off, off + 512);
    if (h.every((c) => c === 0)) return false;
    const ustar = tarField(h, 257, 6).startsWith("ustar");
    const name = (ustar ? tarField(h, 345, 155) + "/" : "") + tarField(h, 0, 100);
    const sizeField = tarField(h, 124, 12).trim();
    if (!/^[0-7]+$/.test(sizeField)) return false; // not a tar (or a size we do not read)
    const size = parseInt(sizeField, 8);
    const typeflag = String.fromCharCode(h[156]!);
    if (name.includes(HS_SECRET_KEY_NAME)) return true;
    if (typeflag === "L" && tarField(b, off + 512, Math.min(size, 4096)).includes(HS_SECRET_KEY_NAME)) return true;
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return false;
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
  const inflateBudget: InflateBudget = { used: 0 };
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
            ? FINDING_TEXT.git
            : FINDING_TEXT.dotfile,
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
    const st = await sys.stat(posix.join(root, e.rel)); // lstat; a swapped file fails later, in the read or the copy
    if (st?.type === "file" && (st.mode & 0o004) === 0) {
      out.push({ level: "warn", kind: "private-file", file: e.rel, detail: `${FINDING_TEXT.privateFile} (mode ${(st.mode & 0o777).toString(8)}); ${FINDING_TEXT.privateFileTail}` });
    }
    if (posix.basename(e.rel) === HS_SECRET_KEY_NAME) {
      out.push(secretKeyFinding(e.rel));
      continue;
    }
    if (ARCHIVE_EXT.test(e.rel) && e.size > MAX_TEXT_BYTES) {
      out.push({ level: "warn", kind: "archive-unchecked", file: e.rel, detail: FINDING_TEXT.archiveUnchecked });
    } else if (e.size <= KEY_SCAN_BYTES || ARCHIVE_EXT.test(e.rel)) {
      const verdict = keyCheck(await readListed(sys, root, e.rel, Math.max(KEY_SCAN_BYTES, MAX_TEXT_BYTES)), inflateBudget);
      if (verdict === "key") {
        out.push(secretKeyFinding(e.rel));
        continue;
      }
      if (verdict === "unchecked") out.push({ level: "warn", kind: "archive-unchecked", file: e.rel, detail: FINDING_TEXT.archiveUnchecked });
    }
    if (IMAGE_NAME.test(e.rel)) {
      if (e.size > MAX_IMAGE_BYTES) {
        out.push({ level: "warn", kind: "too-large", file: e.rel, detail: FINDING_TEXT.imageTooLarge });
        continue;
      }
      const gps = imageHasGps(await readListed(sys, root, e.rel, MAX_IMAGE_BYTES), e.rel);
      if (gps === "gps") out.push({ level: "warn", kind: "gps", file: e.rel, detail: FINDING_TEXT.gps });
      else if (gps === "unreadable") out.push({ level: "info", kind: "image-unreadable", file: e.rel, detail: FINDING_TEXT.imageUnreadable });
      continue;
    }
    if (HTML_EXT.test(e.rel) || CSS_EXT.test(e.rel) || JS_EXT.test(e.rel)) {
      if (e.size > MAX_TEXT_BYTES) {
        out.push({ level: "warn", kind: "too-large", file: e.rel, detail: FINDING_TEXT.textTooLarge });
        continue;
      }
      out.push(...textFindings(e.rel, decodeText(await readListed(sys, root, e.rel, MAX_TEXT_BYTES))));
    }
  }
  return out;
}

/**
 * The reason printed after a warning whose detail is only an address or a name. The other
 * warnings' details already say why.
 */
const WARN_NOTES: Partial<Record<FindingKind, string>> = {
  "external-resource": ` (${FINDING_TEXT.resourceNote})`,
  tracker: ` (${FINDING_TEXT.trackerNote})`,
  "external-redirect": ` (${FINDING_TEXT.redirectNote})`,
  "external-url-in-text": ` (${FINDING_TEXT.textUrlNote})`,
};

export function blockingFindings(findings: Finding[]): Finding[] {
  return findings.filter((f) => f.level === "warn");
}

/** One line per finding, warnings first. File names and URLs are untrusted: sanitised. */
export function formatFindings(findings: Finding[]): string {
  const line = (f: Finding) =>
    f.level === "warn"
      ? `  ! ${sanitizeLogLine(f.file)}: ${sanitizeLogLine(f.detail)}${WARN_NOTES[f.kind] ?? ""}`
      : `  i ${sanitizeLogLine(f.file)}: ${sanitizeLogLine(f.detail)}${f.kind === "external-link" ? ` (${FINDING_TEXT.linkNote})` : ""}`;
  return [...blockingFindings(findings), ...findings.filter((f) => f.level === "info")].map(line).join("\n");
}
