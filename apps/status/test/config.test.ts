import { describe, expect, test } from "bun:test";
import { loadConfig, longRoundWarning, msUntilNextMark } from "../src/config";

describe("config", () => {
  test("defaults", () => {
    expect(loadConfig({})).toEqual({
      socksHost: "127.0.0.1",
      socksPort: 9050,
      dbPath: "/var/lib/anyone-status/status.db",
      outDir: "/var/www/anyone-status",
      intervalMs: 300_000,
      siteTimeoutMs: 60_000,
      listTimeoutMs: 30_000,
      concurrency: 2,
    });
  });

  test("env overrides", () => {
    const c = loadConfig({ SOCKS_PORT: "9150", DB_PATH: "./tmp/s.db", OUT_DIR: "./tmp/www", INTERVAL_MS: "60000" });
    expect(c.socksPort).toBe(9150);
    expect(c.dbPath).toBe("./tmp/s.db");
    expect(c.intervalMs).toBe(60_000);
    expect(loadConfig({ LIST_TIMEOUT_MS: "45000" }).listTimeoutMs).toBe(45_000);
  });

  test("rejects garbage numbers", () => {
    expect(() => loadConfig({ SOCKS_PORT: "abc" })).toThrow(/SOCKS_PORT/);
  });

  test("validates ranges", () => {
    const ok = (env: Record<string, string>) => expect(() => loadConfig(env)).not.toThrow();
    const bad = (env: Record<string, string>, re: RegExp) => expect(() => loadConfig(env)).toThrow(re);
    ok({ SOCKS_PORT: "1" });
    ok({ SOCKS_PORT: "65535" });
    bad({ SOCKS_PORT: "0" }, /SOCKS_PORT/);
    bad({ SOCKS_PORT: "65536" }, /SOCKS_PORT must be an integer between 1 and 65535/);
    ok({ INTERVAL_MS: "10000" });
    bad({ INTERVAL_MS: "9999" }, /INTERVAL_MS must be an integer at least 10000/);
    bad({ INTERVAL_MS: "5" }, /INTERVAL_MS/);
    ok({ CONCURRENCY: "1" });
    ok({ CONCURRENCY: "8" });
    bad({ CONCURRENCY: "0" }, /CONCURRENCY/);
    bad({ CONCURRENCY: "9" }, /CONCURRENCY must be an integer between 1 and 8/);
    ok({ SITE_TIMEOUT_MS: "1000", LIST_TIMEOUT_MS: "1000" });
    bad({ SITE_TIMEOUT_MS: "999" }, /SITE_TIMEOUT_MS must be an integer at least 1000/);
    bad({ LIST_TIMEOUT_MS: "999" }, /LIST_TIMEOUT_MS must be an integer at least 1000/);
    bad({ LIST_TIMEOUT_MS: "1.5" }, /LIST_TIMEOUT_MS/);
  });

  test("msUntilNextMark aligns to interval", () => {
    expect(msUntilNextMark(1_000, 300_000)).toBe(299_000);
    expect(msUntilNextMark(300_000, 300_000)).toBe(300_000);
  });

  test("longRoundWarning only fires when a round outlasts the interval", () => {
    expect(longRoundWarning(299_999, 300_000)).toBeNull();
    expect(longRoundWarning(300_000, 300_000)).toBeNull();
    expect(longRoundWarning(312_340, 300_000)).toBe("round took 312.3s, longer than the 300s interval; next slot skipped");
  });
});
