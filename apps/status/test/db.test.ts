import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { StatusDb } from "../src/db";

const A = { domain: "a.anyone", address: "aaa.anyone" };
const B = { domain: "b.anyone", address: "bbb.anyone" };

describe("StatusDb", () => {
  test("syncSites inserts, updates, and marks removed", () => {
    const db = new StatusDb(":memory:");
    db.syncSites([A, B], 1000);
    db.syncSites([{ ...A, address: "aaa2.anyone" }], 2000);
    const sites = db.sites();
    expect(sites).toEqual([
      { domain: "a.anyone", address: "aaa2.anyone", firstSeen: 1000, lastListed: 2000, removed: false },
      { domain: "b.anyone", address: "bbb.anyone", firstSeen: 1000, lastListed: 1000, removed: true },
    ]);
    db.syncSites([A, B], 3000);
    expect(db.sites().find((s) => s.domain === "b.anyone")!.removed).toBe(false);
  });

  test("syncSites at the same timestamp twice marks the missing domain removed", () => {
    const db = new StatusDb(":memory:");
    db.syncSites([A, B], 1000);
    db.syncSites([A], 1000);
    const by = Object.fromEntries(db.sites().map((s) => [s.domain, s]));
    expect(by["a.anyone"]!.removed).toBe(false);
    expect(by["b.anyone"]!.removed).toBe(true);
  });

  test("syncSites with the clock going backwards still marks removed and never lowers last_listed", () => {
    const db = new StatusDb(":memory:");
    db.syncSites([A, B], 5000);
    db.syncSites([A], 4000);
    const by = Object.fromEntries(db.sites().map((s) => [s.domain, s]));
    expect(by["a.anyone"]!.removed).toBe(false);
    expect(by["a.anyone"]!.lastListed).toBe(5000);
    expect(by["b.anyone"]!.removed).toBe(true);
  });

  test("syncSites with an empty list marks every site removed", () => {
    const db = new StatusDb(":memory:");
    db.syncSites([A, B], 1000);
    db.syncSites([], 2000);
    expect(db.sites().map((s) => s.removed)).toEqual([true, true]);
  });

  test("checks has a (domain, at) index", () => {
    const db = new StatusDb(":memory:");
    const raw = (db as unknown as { db: Database }).db;
    const idx = raw.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'checks'").all();
    expect(idx.map((r) => r.name)).toContain("checks_domain_at");
  });

  test("prune deletes removed sites last listed before the cutoff, keeps others", () => {
    const db = new StatusDb(":memory:");
    const C = { domain: "c.anyone", address: "ccc.anyone" };
    db.syncSites([A, B, C], 1000);
    db.syncSites([A, C], 2000); // b removed, last_listed 1000
    db.syncSites([A], 3000); // c removed, last_listed 2000
    db.prune(1500);
    expect(db.sites().map((s) => [s.domain, s.removed])).toEqual([
      ["a.anyone", false],
      ["c.anyone", true],
    ]);
  });

  test("insertChecks, checksSince, prune", () => {
    const db = new StatusDb(":memory:");
    db.insertChecks([
      { domain: "a.anyone", at: 100, up: true, ms: 50, httpStatus: 200 },
      { domain: "a.anyone", at: 200, up: false, ms: null, httpStatus: null },
    ]);
    expect(db.checksSince(150)).toEqual([{ domain: "a.anyone", at: 200, up: false, ms: null, httpStatus: null }]);
    db.prune(150);
    expect(db.checksSince(0).length).toBe(1);
  });

  test("meta get/set", () => {
    const db = new StatusDb(":memory:");
    expect(db.getMeta("x")).toBeNull();
    db.setMeta("x", "1");
    db.setMeta("x", "2");
    expect(db.getMeta("x")).toBe("2");
    db.deleteMeta("x");
    expect(db.getMeta("x")).toBeNull();
  });
});
