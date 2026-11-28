export interface StatusConfig {
  socksHost: string;
  socksPort: number;
  dbPath: string;
  outDir: string;
  intervalMs: number;
  siteTimeoutMs: number;
  /** HTTP timeout for each hosts-list fetch (signer request). */
  listTimeoutMs: number;
  concurrency: number;
}

function int(env: Record<string, string | undefined>, key: string, fallback: number, min: number, max = Infinity): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  const range = max === Infinity ? `at least ${min}` : `between ${min} and ${max}`;
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} must be an integer ${range}, got "${raw}"`);
  return n;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): StatusConfig {
  return {
    socksHost: env.SOCKS_HOST || "127.0.0.1",
    socksPort: int(env, "SOCKS_PORT", 9050, 1, 65535),
    dbPath: env.DB_PATH || "/var/lib/anyone-status/status.db",
    outDir: env.OUT_DIR || "/var/www/anyone-status",
    intervalMs: int(env, "INTERVAL_MS", 300_000, 10_000),
    siteTimeoutMs: int(env, "SITE_TIMEOUT_MS", 60_000, 1_000),
    listTimeoutMs: int(env, "LIST_TIMEOUT_MS", 30_000, 1_000),
    concurrency: int(env, "CONCURRENCY", 2, 1, 8),
  };
}

export function msUntilNextMark(now: number, intervalMs: number): number {
  return intervalMs - (now % intervalMs);
}

/** The warn line for a round that ran past its slot, or null when it fit. */
export function longRoundWarning(durationMs: number, intervalMs: number): string | null {
  if (durationMs <= intervalMs) return null;
  return `round took ${(durationMs / 1000).toFixed(1)}s, longer than the ${Math.round(intervalMs / 1000)}s interval; next slot skipped`;
}
