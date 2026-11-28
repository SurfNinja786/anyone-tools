import { describe, expect, test } from "bun:test";
import { checkSites, type Probe } from "../src/checker";

const entries = [
  { domain: "up.anyone", address: "up-addr" },
  { domain: "flaky.anyone", address: "flaky-addr" },
  { domain: "down.anyone", address: "down-addr" },
  { domain: "err500.anyone", address: "err-addr" },
];

describe("checkSites", () => {
  test("up, retry-then-up, down after retry, any status = up", async () => {
    const attempts: Record<string, number> = {};
    const probe: Probe = async (address) => {
      attempts[address] = (attempts[address] ?? 0) + 1;
      if (address === "up-addr") return { status: 200, ms: 120 };
      if (address === "flaky-addr" && attempts[address] === 2) return { status: 200, ms: 900 };
      if (address === "err-addr") return { status: 500, ms: 80 };
      throw new Error("timeout");
    };
    const rows = await checkSites(entries, probe, { concurrency: 2, now: () => 42 });
    const by = Object.fromEntries(rows.map((r) => [r.domain, r]));
    expect(by["up.anyone"]).toEqual({ domain: "up.anyone", at: 42, up: true, ms: 120, httpStatus: 200 });
    expect(by["flaky.anyone"]!.up).toBe(true);
    expect(by["down.anyone"]).toEqual({ domain: "down.anyone", at: 42, up: false, ms: null, httpStatus: null });
    expect(by["err500.anyone"]!.up).toBe(true);
    expect(by["err500.anyone"]!.httpStatus).toBe(500);
    expect(attempts["down-addr"]).toBe(2);
    expect(attempts["up-addr"]).toBe(1);
  });

  test("respects concurrency", async () => {
    let active = 0;
    let peak = 0;
    const probe: Probe = async () => {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep(10);
      active--;
      return { status: 200, ms: 10 };
    };
    const many = Array.from({ length: 8 }, (_, i) => ({ domain: `s${i}.anyone`, address: `a${i}` }));
    const rows = await checkSites(many, probe, { concurrency: 2, now: () => 1 });
    expect(rows.length).toBe(8);
    expect(peak).toBe(2);
  });

  test("concurrency NaN still checks every site", async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ domain: `s${i}.anyone`, address: `a${i}` }));
    const rows = await checkSites(many, async () => ({ status: 200, ms: 1 }), { concurrency: NaN, now: () => 1 });
    expect(rows.map((r) => r.domain)).toEqual(many.map((e) => e.domain));
  });

  test("results are in input order even when later sites finish first", async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ domain: `s${i}.anyone`, address: `a${i}` }));
    const probe: Probe = async (address) => {
      await Bun.sleep(5 * (6 - Number(address.slice(1))));
      return { status: 200, ms: 1 };
    };
    const rows = await checkSites(many, probe, { concurrency: 3, now: () => 1 });
    expect(rows.map((r) => r.domain)).toEqual(many.map((e) => e.domain));
  });
});
