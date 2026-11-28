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

/** Checks every entry with at most `concurrency` probes in flight. Results are in input order. */
export async function checkSites(
  entries: HostEntry[],
  probe: Probe,
  opts: { concurrency: number; now: () => number },
): Promise<CheckRow[]> {
  const results = new Array<CheckRow>(entries.length);
  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      const i = next++;
      results[i] = await checkOne(entries[i]!, probe, opts.now());
    }
  };
  const workers = Math.max(1, Math.floor(opts.concurrency) || 1);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
