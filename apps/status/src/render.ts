import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DOMAIN_PATTERN } from "@anyone-tools/hosts-list";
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
  /** When the last round that recorded checks ran, or null if none has. */
  lastRoundAt: number | null;
  sites: SiteView[];
}

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
const human = (t: number | null) => (t === null ? "never" : `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`);
/** Truncates, never rounds up: 0.9996 is 99.9%, and only exactly 1 is 100%. */
const pct = (v: number | null) => {
  if (v === null) return "—";
  if (v === 1) return "100%";
  return `${(Math.floor(v * 1000) / 10).toFixed(1)}%`;
};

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
      last_round_at: iso(m.lastRoundAt),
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

/** Defense in depth: only names that pass the hosts-list domain check become links. */
function siteName(domain: string): string {
  const text = escapeHtml(domain);
  return DOMAIN_PATTERN.test(domain) ? `<a href="http://${text}/">${text}</a>` : text;
}

function row(s: SiteView): string {
  const state = s.stats.up === null ? "unknown" : s.stats.up ? "up" : "down";
  const bars = s.stats.bars.map((v) => `<span class="bar ${barClass(v)}" title="${pct(v)}"></span>`).join("");
  return `<tr class="${s.removed ? "removed" : ""}">
  <td><span class="dot ${state}" aria-label="${state}"></span></td>
  <td>${siteName(s.domain)}${s.removed ? ' <small>(no longer listed)</small>' : ""}<br><small class="addr">${escapeHtml(s.address)}</small></td>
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
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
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
<footer>Checks every registered <code>.anyone</code> name from the signed Anyone hosts list about every 5 minutes, through the Anyone network. A site counts as up when it answers any HTTP response. Page content is never read or stored. Data: <a href="status.json">status.json</a>.</footer>
</body>
</html>
`;
}

export async function writeAtomic(dir: string, name: string, content: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(tmp, content, "utf8");
    await rename(tmp, join(dir, name));
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {}); // keep the original error
    throw e;
  }
}

/** Removes temp files that writeAtomic left behind (e.g. after a crash). Returns how many were removed. */
export async function sweepTempFiles(dir: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
  let removed = 0;
  for (const e of entries) {
    if (e.isFile() && /^\..+\.tmp$/.test(e.name)) {
      await rm(join(dir, e.name), { force: true });
      removed++;
    }
  }
  return removed;
}
