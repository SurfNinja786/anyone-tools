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
  | "too-large";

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
const isLetter = (c: string | undefined) => c !== undefined && /[a-zA-Z]/.test(c);

/** Elements whose content is text, not markup, in an HTML document (but markup inside svg or math). */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"]);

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
 * How htmlTags reads a page. Browsers read the same bytes differently by context (raw text, foreign
 * content and its integration points, CDATA, bogus comments), and modelling the tree builder is a
 * differential waiting to happen, so extractHtmlUrls runs every mode and takes the union:
 * - "html": comments skipped; raw-text element content skipped up to its end tag, as in an HTML body.
 * - "markup": comments skipped; raw-text content read as markup, as inside svg or math.
 * - "quote-blind": like "markup", but quotes are ordinary characters, so a tag always ends at the
 *   next ">" and no quote (in a bogus comment, CDATA, a script string, ...) can hide a later tag.
 *   Surrounding quotes are stripped from values.
 */
export type TagMode = "html" | "markup" | "quote-blind";
export const TAG_MODES: readonly TagMode[] = ["html", "markup", "quote-blind"];

/**
 * Start tags and their attributes in one linear pass. "/" and whitespace separate attributes; in
 * the quoting modes a ">" inside a quoted value does not end the tag. Comments (to "-->", "--!>",
 * or an abrupt "<!-->" / "<!--->") are skipped in every mode; an unclosed comment runs to the end.
 * Fail-safe: an unterminated quote or the end of the file inside a tag never ends the scan early.
 * The tag read so far is yielded, and the scan resumes right after the unterminated quote (the
 * text before it was already read as this tag's attributes, so nothing is read twice). Hand-written
 * rather than a regex: quote-aware regexes backtrack, and past a few MB JavaScriptCore silently
 * returned no match, hiding later tags.
 */
export function* htmlTags(html: string, mode: TagMode = "html"): Generator<HtmlTag> {
  const n = html.length;
  const quotes = mode !== "quote-blind";
  const commentEnd = forwardFinder(html, "-->");
  const commentBangEnd = forwardFinder(html, "--!>");
  const endTags = new Map<string, RegExp>();
  let i = 0;
  scan: while ((i = html.indexOf("<", i)) >= 0) {
    if (html.startsWith("<!--", i)) {
      const k = i + 4;
      if (html[k] === ">") i = k + 1;
      else if (html.startsWith("->", k)) i = k + 2;
      else {
        const a = commentEnd(k);
        const b = commentBangEnd(k);
        if (a < 0 && b < 0) return; // unclosed: the rest of the file is a comment
        i = a >= 0 && (b < 0 || a < b) ? a + 3 : b + 4;
      }
      continue;
    }
    let j = i + 1;
    if (!isLetter(html[j])) {
      i = j;
      continue;
    }
    const nameStart = j;
    while (j < n && !isSpace(html[j]) && html[j] !== "/" && html[j] !== ">") j++;
    const tag: HtmlTag = { name: html.slice(nameStart, j).toLowerCase(), attrs: [] };
    for (;;) {
      while (j < n && (isSpace(html[j]) || html[j] === "/")) j++;
      if (j >= n) {
        yield tag; // end of file inside a tag: everything up to it was read as attributes
        return;
      }
      if (html[j] === ">") {
        j++;
        break;
      }
      const attrStart = j++; // a first "=" belongs to the name
      while (j < n && !isSpace(html[j]) && html[j] !== "/" && html[j] !== ">" && html[j] !== "=") j++;
      const attr = html.slice(attrStart, j).toLowerCase();
      while (j < n && isSpace(html[j])) j++;
      let value = "";
      if (html[j] === "=") {
        j++;
        while (j < n && isSpace(html[j])) j++;
        const q = html[j];
        if (quotes && (q === '"' || q === "'")) {
          const end = html.indexOf(q, j + 1);
          if (end < 0) {
            // Unterminated (this is the last quote of its kind): yield what we have, resume after it.
            yield tag;
            i = j + 1;
            continue scan;
          }
          value = html.slice(j + 1, end);
          j = end + 1;
        } else {
          const start = j;
          while (j < n && !isSpace(html[j]) && html[j] !== ">") j++;
          value = html.slice(start, j);
          if (!quotes) value = value.replace(/^["']|["']$/g, "");
        }
      }
      tag.attrs.push([attr, value]);
    }
    yield tag;
    i = j;
    if (mode === "html" && RAW_TEXT.has(tag.name)) {
      let end = endTags.get(tag.name);
      if (!end) endTags.set(tag.name, (end = new RegExp(`</${tag.name}(?=[\\t\\n\\f\\r />])`, "gi")));
      end.lastIndex = i;
      const m = end.exec(html);
      if (!m) return; // unclosed: the rest of the file is its text
      i = m.index;
    }
  }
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
 * URLs in HTML attributes, entity-decoded, from every TagMode, merged and deduplicated by
 * attribute and value (first occurrence kept, html mode first). <a>/<area> href are navigation
 * ("links"); a meta refresh navigates without a click ("redirects"); everything else loads
 * ("resources"). The extra modes can add false positives (tags written inside a script string);
 * those are warnings the owner can check or --force past, never a hidden load.
 */
export function extractHtmlUrls(html: string): { resources: string[]; links: string[]; redirects: string[] } {
  const out = { resources: [] as string[], links: [] as string[], redirects: [] as string[] };
  const seen = new Set<string>();
  const add = (list: keyof typeof out, attr: string, url: string) => {
    const key = `${list}\0${attr}\0${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    out[list].push(url);
  };
  for (const mode of TAG_MODES) {
    for (const { name, attrs } of htmlTags(html, mode)) {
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
  }
  return out;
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
    const { resources, links, redirects } = extractHtmlUrls(text);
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
