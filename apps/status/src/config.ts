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

function int(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${key} must be a positive integer, got "${raw}"`);
  return n;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): StatusConfig {
  return {
    socksHost: env.SOCKS_HOST || "127.0.0.1",
    socksPort: int(env, "SOCKS_PORT", 9050),
    dbPath: env.DB_PATH || "/var/lib/anyone-status/status.db",
    outDir: env.OUT_DIR || "/var/www/anyone-status",
    intervalMs: int(env, "INTERVAL_MS", 300_000),
    siteTimeoutMs: int(env, "SITE_TIMEOUT_MS", 60_000),
    listTimeoutMs: int(env, "LIST_TIMEOUT_MS", 30_000),
    concurrency: int(env, "CONCURRENCY", 2),
  };
}

export function msUntilNextMark(now: number, intervalMs: number): number {
  return intervalMs - (now % intervalMs);
}
