import { describe, expect, test } from "bun:test";
import { HostsListError, type FetchedHostsList } from "@anyone-tools/hosts-list";
import { StatusDb } from "../src/db";
import { runRound, type RoundDeps } from "../src/round";

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
const list: FetchedHostsList = {
  published: new Date(T0 - 60_000),
  validUntil: new Date(T0 + 86_400_000),
  signer: "s.anyone",
  entries: [
    { domain: "up.anyone", address: "up-addr" },
    { domain: "down.anyone", address: "down-addr" },
  ],
  dropped: [],
  rejected: [],
};

function deps(over: Partial<RoundDeps> = {}): RoundDeps & { files: Record<string, string>; logs: string[] } {
  const files: Record<string, string> = {};
  const logs: string[] = [];
  return {
    db: new StatusDb(":memory:"),
    socksReachable: async () => true,
    fetchList: async () => list,
    probe: async (a) => {
      if (a === "up-addr") return { status: 200, ms: 100 };
      throw new Error("timeout");
    },
    now: () => T0,
    concurrency: 2,
    log: (level, msg) => logs.push(`${level}: ${msg}`),
    write: async (name, content) => {
      files[name] = content;
    },
    files,
    logs,
    ...over,
  };
}

describe("runRound", () => {
  test("happy path records checks and writes both files", async () => {
    const d = deps();
    const m = await runRound(d);
    expect(m.checkerState).toBe("ok");
    expect(d.db.checksSince(0).length).toBe(2);
    const json = JSON.parse(d.files["status.json"]!);
    const by = Object.fromEntries(json.sites.map((s: any) => [s.domain, s]));
    expect(by["up.anyone"].up).toBe(true);
    expect(by["down.anyone"].up).toBe(false);
    expect(d.files["index.html"]).toContain("up.anyone");
  });

  test("last_round_at is published after a recorded round and kept through an offline one", async () => {
    const d = deps({ socksReachable: async () => false });
    let m = await runRound(d);
    expect(m.lastRoundAt).toBeNull();
    expect(JSON.parse(d.files["status.json"]!).last_round_at).toBeNull();
    d.socksReachable = async () => true;
    m = await runRound(d);
    expect(m.lastRoundAt).toBe(T0);
    d.socksReachable = async () => false;
    d.now = () => T0 + 300_000;
    m = await runRound(d);
    expect(m.lastRoundAt).toBe(T0);
    expect(JSON.parse(d.files["status.json"]!).last_round_at).toBe(new Date(T0).toISOString());
  });

  test("anon client down → no checks recorded, offline state with since", async () => {
    const d = deps({ socksReachable: async () => false });
    const m = await runRound(d);
    expect(m.checkerState).toBe("offline");
    expect(m.offlineSince).toBe(T0);
    expect(d.db.checksSince(0).length).toBe(0);
    expect(d.files["index.html"]).toContain("Checker offline since");
  });

  test("fetch failure falls back to last good list", async () => {
    const d = deps();
    await runRound(d);
    d.fetchList = async () => {
      throw new HostsListError("fetch", "all unreachable");
    };
    d.now = () => T0 + 300_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("stale-list");
    expect(d.db.checksSince(0).length).toBe(4);
  });

  test("stale list with every probe failing → anon not bootstrapped: nothing recorded, offline", async () => {
    const d = deps();
    await runRound(d);
    const before = d.db.checksSince(0).length;
    d.fetchList = async () => {
      throw new HostsListError("fetch", "all unreachable");
    };
    d.probe = async () => {
      throw new Error("timeout");
    };
    d.now = () => T0 + 300_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("offline");
    expect(m.offlineSince).toBe(T0 + 300_000);
    expect(d.db.checksSince(0).length).toBe(before);
    expect(d.logs).toContain("warn: list fetch and all probes failed; treating anon client as not bootstrapped");
    expect(d.files["index.html"]).toContain("Checker offline since");
  });

  test("not-bootstrapped offline_since keeps its first value across rounds", async () => {
    const d = deps();
    await runRound(d);
    d.fetchList = async () => {
      throw new HostsListError("fetch", "all unreachable");
    };
    d.probe = async () => {
      throw new Error("timeout");
    };
    d.now = () => T0 + 300_000;
    await runRound(d);
    d.now = () => T0 + 600_000;
    const m = await runRound(d);
    expect(m.offlineSince).toBe(T0 + 300_000);
  });

  test("stale list with at least one probe up records checks as stale-list", async () => {
    const d = deps();
    await runRound(d);
    d.fetchList = async () => {
      throw new HostsListError("fetch", "all unreachable");
    };
    d.now = () => T0 + 300_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("stale-list");
    expect(m.offlineSince).toBeNull();
    expect(d.db.checksSince(0).length).toBe(4);
  });

  test("published stats include the round that just ran (advancing clock)", async () => {
    let t = T0;
    const d = deps({ now: () => (t += 1000) });
    const m = await runRound(d);
    const up = m.sites.find((s) => s.domain === "up.anyone")!;
    expect(up.stats.uptime24h).toBe(1);
    expect(m.generatedAt).toBeGreaterThan(up.stats.lastCheck!);
  });

  test("corrupt last_good_list meta: offline round still publishes and the meta is deleted", async () => {
    const d = deps({ socksReachable: async () => false });
    d.db.setMeta("last_good_list", "{bad");
    const m = await runRound(d);
    expect(m.checkerState).toBe("offline");
    expect(m.listPublished).toBeNull();
    expect(d.files["status.json"]).toBeDefined();
    expect(d.files["index.html"]).toBeDefined();
    expect(d.db.getMeta("last_good_list")).toBeNull();
    expect(d.logs.some((l) => l.startsWith("error:") && l.includes("last_good_list"))).toBe(true);
  });

  test("wrong-shape last_good_list plus a fetch failure → no-list, no throw", async () => {
    const d = deps({
      fetchList: async () => {
        throw new HostsListError("fetch", "down");
      },
    });
    d.db.setMeta("last_good_list", JSON.stringify({ published: 1, validUntil: T0 + 86_400_000, entries: [{ domain: 5 }] }));
    const m = await runRound(d);
    expect(m.checkerState).toBe("no-list");
    expect(d.db.getMeta("last_good_list")).toBeNull();
    expect(d.db.checksSince(0).length).toBe(0);
  });

  test("non-numeric offline_since publishes offlineSince null", async () => {
    const d = deps({ socksReachable: async () => false });
    d.db.setMeta("offline_since", "abc");
    const m = await runRound(d);
    expect(m.checkerState).toBe("offline");
    expect(m.offlineSince).toBeNull();
    expect(JSON.parse(d.files["status.json"]!).offline_since).toBeNull();
  });

  test("logs the round duration", async () => {
    let t = T0;
    const d = deps({ now: () => (t += 1500) });
    await runRound(d);
    const line = d.logs.find((l) => l.startsWith("info: round finished in "));
    expect(line).toMatch(/^info: round finished in \d+\.\ds$/);
  });

  test("write failing after insertChecks rejects, keeps the checks, and the next round republishes", async () => {
    const d = deps();
    const goodWrite = d.write;
    d.write = async () => {
      throw new Error("disk full");
    };
    await expect(runRound(d)).rejects.toThrow("disk full");
    expect(d.db.checksSince(0).length).toBe(2);
    expect(d.files["status.json"]).toBeUndefined();
    d.write = goodWrite;
    d.now = () => T0 + 300_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("ok");
    expect(d.db.checksSince(0).length).toBe(4);
    expect(JSON.parse(d.files["status.json"]!).sites.length).toBe(2);
    expect(d.files["index.html"]).toContain("up.anyone");
  });

  test("insertChecks throwing rejects the round", async () => {
    const d = deps();
    d.db.insertChecks = () => {
      throw new Error("database is locked");
    };
    await expect(runRound(d)).rejects.toThrow("database is locked");
  });

  test("fetchList throwing a plain Error is handled as a fetch failure", async () => {
    const d = deps();
    await runRound(d);
    d.fetchList = async () => {
      throw new Error("socket hang up");
    };
    d.now = () => T0 + 300_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("stale-list");
    expect(d.logs.some((l) => l.startsWith("warn: hosts list rejected (fetch)") && l.includes("socket hang up"))).toBe(true);
    expect(d.db.checksSince(0).length).toBe(4);
  });

  test("tampered list is rejected loudly and not used", async () => {
    const d = deps({
      fetchList: async () => {
        throw new HostsListError("signature", "bad sig");
      },
    });
    const m = await runRound(d);
    expect(m.checkerState).toBe("no-list");
    expect(d.logs.some((l) => l.startsWith("error:") && l.includes("signature"))).toBe(true);
    expect(d.db.checksSince(0).length).toBe(0);
  });

  test("a successful fetch still logs signers that served a rejected document", async () => {
    const d = deps({
      fetchList: async () => ({
        ...list,
        rejected: [
          { signer: "bad.anyone", code: "signature", message: "Ed25519 signature invalid" },
          { signer: "old.anyone", code: "expired", message: "list expired at x" },
        ],
      }),
    });
    const m = await runRound(d);
    expect(m.checkerState).toBe("ok");
    expect(d.logs).toContain("error: hosts list rejected (signature): bad.anyone: Ed25519 signature invalid");
    expect(d.logs).toContain("warn: hosts list rejected (expired): old.anyone: list expired at x");
  });

  test("expired last-good list is not used", async () => {
    const d = deps();
    await runRound(d);
    d.fetchList = async () => {
      throw new HostsListError("fetch", "down");
    };
    d.now = () => T0 + 2 * 86_400_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("no-list");
  });

  test("prunes checks older than 7 days", async () => {
    const d = deps();
    d.db.insertChecks([{ domain: "up.anyone", at: T0 - 8 * 86_400_000, up: true, ms: 1, httpStatus: 200 }]);
    await runRound(d);
    expect(d.db.checksSince(0).every((c) => c.at === T0)).toBe(true);
  });

  test("offline_since clears after recovery", async () => {
    const d = deps({ socksReachable: async () => false });
    await runRound(d);
    d.socksReachable = async () => true;
    const m = await runRound(d);
    expect(m.offlineSince).toBeNull();
    expect(m.checkerState).toBe("ok");
  });

  test("dropped entries are logged JSON-escaped, never as raw control bytes", async () => {
    const d = deps({ fetchList: async () => ({ ...list, dropped: [{ domain: "evil\x1b[31m.anyone", address: "x" }] }) });
    await runRound(d);
    const line = d.logs.find((l) => l.startsWith("warn: dropped"));
    expect(line).toBeDefined();
    expect(line!.includes("\x1b")).toBe(false);
  });

  test("no-list after a plain fetch failure keeps offline_since (client not proven)", async () => {
    const d = deps({ socksReachable: async () => false });
    await runRound(d);
    d.socksReachable = async () => true;
    d.fetchList = async () => {
      throw new HostsListError("fetch", "all unreachable");
    };
    d.now = () => T0 + 300_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("no-list");
    expect(m.offlineSince).toBe(T0);
  });

  test("no-list after a signature failure clears offline_since (a document arrived)", async () => {
    const d = deps({ socksReachable: async () => false });
    await runRound(d);
    d.socksReachable = async () => true;
    d.fetchList = async () => {
      throw new HostsListError("signature", "bad sig");
    };
    d.now = () => T0 + 300_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("no-list");
    expect(m.offlineSince).toBeNull();
  });

  test("stale list with a non-fetch code and every probe down records checks as stale-list", async () => {
    const d = deps();
    await runRound(d);
    const before = d.db.checksSince(0).length;
    d.fetchList = async () => {
      throw new HostsListError("expired", "list expired");
    };
    d.probe = async () => {
      throw new Error("timeout");
    };
    d.now = () => T0 + 300_000;
    const m = await runRound(d);
    expect(m.checkerState).toBe("stale-list");
    expect(m.offlineSince).toBeNull();
    expect(d.db.checksSince(0).length).toBe(before + 2);
    expect(d.logs.some((l) => l.includes("not bootstrapped"))).toBe(false);
  });
});
