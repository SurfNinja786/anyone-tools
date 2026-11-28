import type { CheckRow } from "./db";

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface SiteStats {
  up: boolean | null;
  lastCheck: number | null;
  ms: number | null;
  httpStatus: number | null;
  /** Fraction 0..1, or null when there are no checks in the window. */
  uptime24h: number | null;
  uptime7d: number | null;
  /** 7 daily buckets, oldest first. Each is an up fraction or null. */
  bars: (number | null)[];
}

function fraction(rows: CheckRow[]): number | null {
  if (rows.length === 0) return null;
  return rows.filter((r) => r.up).length / rows.length;
}

/** `checks` must all belong to one site. */
export function computeStats(checks: CheckRow[], now: number): SiteStats {
  const latest = checks.reduce<CheckRow | null>((a, b) => (a === null || b.at > a.at ? b : a), null);
  const inWindow = (days: number) => checks.filter((r) => r.at > now - days * DAY_MS && r.at <= now);
  const bars: (number | null)[] = [];
  for (let i = 0; i < 7; i++) {
    const start = now - (7 - i) * DAY_MS;
    const end = now - (6 - i) * DAY_MS;
    bars.push(fraction(checks.filter((r) => r.at > start && r.at <= end)));
  }
  return {
    up: latest?.up ?? null,
    lastCheck: latest?.at ?? null,
    ms: latest?.ms ?? null,
    httpStatus: latest?.httpStatus ?? null,
    uptime24h: fraction(inWindow(1)),
    uptime7d: fraction(inWindow(7)),
    bars,
  };
}
