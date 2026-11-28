import { describe, expect, test } from "bun:test";
import { computeStats, DAY_MS } from "../src/stats";
import type { CheckRow } from "../src/db";

const NOW = 10 * DAY_MS;
const c = (at: number, up: boolean, ms: number | null = up ? 100 : null): CheckRow => ({
  domain: "a.anyone",
  at,
  up,
  ms,
  httpStatus: up ? 200 : null,
});

describe("computeStats", () => {
  test("no checks → all null, 7 null bars", () => {
    const s = computeStats([], NOW);
    expect(s).toEqual({ up: null, lastCheck: null, ms: null, httpStatus: null, uptime24h: null, uptime7d: null, bars: [null, null, null, null, null, null, null] });
  });

  test("latest check wins for current state", () => {
    const s = computeStats([c(NOW - 2000, true), c(NOW - 1000, false)], NOW);
    expect(s.up).toBe(false);
    expect(s.lastCheck).toBe(NOW - 1000);
    expect(s.ms).toBeNull();
  });

  test("uptime 24h vs 7d", () => {
    const checks = [
      c(NOW - 3 * DAY_MS, false),
      c(NOW - 3 * DAY_MS + 1, false),
      c(NOW - 1000, true),
      c(NOW - 500, true),
    ];
    const s = computeStats(checks, NOW);
    expect(s.uptime24h).toBe(1);
    expect(s.uptime7d).toBe(0.5);
  });

  test("bars bucket by day, oldest first, today last", () => {
    const s = computeStats([c(NOW - 100, true), c(NOW - 6 * DAY_MS - 100, false), c(NOW - 6 * DAY_MS - 50, true)], NOW);
    expect(s.bars).toEqual([0.5, null, null, null, null, null, 1]);
  });

  test("ignores checks older than 7 days", () => {
    const s = computeStats([c(NOW - 8 * DAY_MS, false)], NOW);
    expect(s.uptime7d).toBeNull();
    expect(s.up).toBe(false); // still the latest known state
  });
});
