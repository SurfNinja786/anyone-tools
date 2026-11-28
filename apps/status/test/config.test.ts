import { describe, expect, test } from "bun:test";
import { loadConfig, msUntilNextMark } from "../src/config";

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

  test("msUntilNextMark aligns to interval", () => {
    expect(msUntilNextMark(1_000, 300_000)).toBe(299_000);
    expect(msUntilNextMark(300_000, 300_000)).toBe(300_000);
  });
});
