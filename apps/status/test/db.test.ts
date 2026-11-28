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
