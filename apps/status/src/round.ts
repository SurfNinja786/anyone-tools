import type { LogLevel } from "@anyone-tools/common";
import { HostsListError, TAMPER_CODES, type FetchedHostsList, type HostEntry } from "@anyone-tools/hosts-list";
import { checkSites, type Probe } from "./checker";
import type { CheckRow, StatusDb } from "./db";
import { renderHtml, renderJson, type CheckerState, type PageModel } from "./render";
import { computeStats, DAY_MS } from "./stats";

export type { LogLevel };

export interface RoundDeps {
  db: StatusDb;
  socksReachable: () => Promise<boolean>;
  fetchList: () => Promise<FetchedHostsList>;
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
const META_LAST_ROUND = "last_round_at";

/** Parses a numeric meta value; anything missing or non-numeric is null. */
function metaTime(db: StatusDb, key: string): number | null {
  const raw = db.getMeta(key);
  const n = raw === null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? n : null;
}

function isStoredList(v: unknown): v is StoredList {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Number.isFinite(o.published) &&
    Number.isFinite(o.validUntil) &&
    Array.isArray(o.entries) &&
    o.entries.every(
      (e) => typeof e === "object" && e !== null && typeof e.domain === "string" && typeof e.address === "string",
    )
  );
}

/** Returns the stored last-good list. A corrupt one is deleted, reported via `onCorrupt`, and treated as absent. */
function loadLastGood(db: StatusDb, onCorrupt?: (reason: string) => void): StoredList | null {
  const raw = db.getMeta(META_LIST);
  if (!raw) return null;
  let reason: string;
  try {
    const v: unknown = JSON.parse(raw);
    if (isStoredList(v)) return v;
    reason = "wrong shape";
  } catch (e) {
    reason = `invalid JSON: ${(e as Error).message}`;
  }
  db.deleteMeta(META_LIST);
  onCorrupt?.(reason);
  return null;
}

function corruptLogger(log?: RoundDeps["log"]): ((reason: string) => void) | undefined {
  return log && ((reason) => log("error", `stored ${META_LIST} is corrupt (${reason}); deleted it`));
}

export function buildModel(db: StatusDb, now: number, state: CheckerState, log?: RoundDeps["log"]): PageModel {
  const checks = db.checksSince(now - 7 * DAY_MS);
  const last = loadLastGood(db, corruptLogger(log));
  const byDomain = new Map<string, CheckRow[]>();
  for (const c of checks) {
    const a = byDomain.get(c.domain);
    if (a) a.push(c);
    else byDomain.set(c.domain, [c]);
  }
  return {
    generatedAt: now,
    listPublished: last?.published ?? null,
    checkerState: state,
    offlineSince: metaTime(db, META_OFFLINE),
    lastRoundAt: metaTime(db, META_LAST_ROUND),
    sites: db.sites().map((s) => ({
      domain: s.domain,
      address: s.address,
      removed: s.removed,
      stats: computeStats(byDomain.get(s.domain) ?? [], now),
    })),
  };
}

/** Takes a fresh timestamp so the stats window includes checks stamped during this round. */
async function publish(d: RoundDeps, state: CheckerState): Promise<PageModel> {
  const model = buildModel(d.db, d.now(), state, d.log);
  await d.write("status.json", renderJson(model));
  await d.write("index.html", renderHtml(model));
  return model;
}

export async function runRound(d: RoundDeps): Promise<PageModel> {
  const start = d.now();
  try {
    return await round(d, start);
  } finally {
    d.log("info", `round finished in ${((d.now() - start) / 1000).toFixed(1)}s`);
  }
}

async function round(d: RoundDeps, now: number): Promise<PageModel> {

  if (!(await d.socksReachable())) {
    if (!d.db.getMeta(META_OFFLINE)) d.db.setMeta(META_OFFLINE, String(now));
    d.log("warn", "anon SOCKS port unreachable; skipping round");
    return publish(d, "offline");
  }

  let entries: HostEntry[];
  let state: CheckerState = "ok";
  // True once something proves the anon client can reach signers: a verified list, or any
  // error other than "fetch" (a document arrived, even if it was rejected).
  let clientProven = true;
  try {
    const list = await d.fetchList();
    // A later signer succeeded, but an earlier one served a bad document: still report it.
    for (const r of list.rejected) {
      d.log(TAMPER_CODES.includes(r.code) ? "error" : "warn", `hosts list rejected (${r.code}): ${r.signer}: ${r.message}`);
    }
    const stored: StoredList = {
      published: list.published.getTime(),
      validUntil: list.validUntil.getTime(),
      entries: list.entries,
    };
    d.db.deleteMeta(META_OFFLINE); // a verified fetch proves the anon client works
    d.db.setMeta(META_LIST, JSON.stringify(stored));
    d.db.syncSites(list.entries, now);
    if (list.dropped.length) {
      const names = JSON.stringify(list.dropped.map((e) => e.domain)).slice(0, 500);
      d.log("warn", `dropped malformed or duplicate entries: ${names}`);
    }
    entries = list.entries;
  } catch (e) {
    const err = e instanceof HostsListError ? e : new HostsListError("fetch", String(e));
    const tamper = TAMPER_CODES.includes(err.code);
    clientProven = err.code !== "fetch";
    d.log(tamper ? "error" : "warn", `hosts list rejected (${err.code}): ${err.message}`);
    const last = loadLastGood(d.db, corruptLogger(d.log));
    if (!last || last.validUntil <= now) {
      // Any code but "fetch" means a document arrived, which proves the anon client works.
      if (clientProven) d.db.deleteMeta(META_OFFLINE);
      return publish(d, "no-list");
    }
    entries = last.entries;
    state = "stale-list";
  }

  const rows = await checkSites(entries, d.probe, { concurrency: d.concurrency, now: d.now });
  if (state === "stale-list") {
    // The SOCKS port can be open while anon is still bootstrapping: every signer fetch and
    // every probe fails. Per the spec, that is "client not bootstrapped": record nothing.
    // Skipped when the client is proven: then every site really is down.
    if (!clientProven && rows.length > 0 && rows.every((r) => !r.up)) {
      if (!d.db.getMeta(META_OFFLINE)) d.db.setMeta(META_OFFLINE, String(now));
      d.log("warn", "list fetch and all probes failed; treating anon client as not bootstrapped");
      return publish(d, "offline");
    }
    d.db.deleteMeta(META_OFFLINE);
  }
  d.db.insertChecks(rows);
  d.db.prune(now - 7 * DAY_MS);
  d.db.setMeta(META_LAST_ROUND, String(now));
  d.log("info", `checked ${rows.length} sites: ${rows.filter((r) => r.up).length} up`);
  return publish(d, state);
}
