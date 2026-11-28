import { describe, expect, test } from "bun:test";
import { LIVE_SIGNERS, type FetchedHostsList } from "@anyone-tools/hosts-list";
import {
  checkName,
  NAME_POLL_INTERVAL_MS,
  NAME_POLL_TIMEOUT_MS,
  NameError,
  normalizeName,
  UNS_RECORD_KEY,
  unsInstructions,
  waitForName,
} from "../src/name/uns";

const MINE = LIVE_SIGNERS[0];
const OTHER = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone";

function list(entries: { domain: string; address: string }[]): FetchedHostsList {
  return { published: new Date(0), validUntil: new Date(0), signer: LIVE_SIGNERS[0], entries, dropped: [], rejected: [] };
}

describe("normalizeName", () => {
  test("lowercases and trims, drops a trailing dot", () => {
    expect(normalizeName("  MySite.Anyone. ")).toBe("mysite.anyone");
  });
  test("refuses names outside .anyone and malformed labels", () => {
    expect(() => normalizeName("mysite.com")).toThrow(NameError);
    expect(() => normalizeName("-bad.anyone")).toThrow(NameError);
    expect(() => normalizeName("a b.anyone")).toThrow(NameError);
  });
  test("refuses a 56-character address given as a name", () => {
    expect(() => normalizeName(MINE)).toThrow(/address, not a name/);
  });
});

describe("unsInstructions", () => {
  test("names the record key and value and never asks for a wallet connection", () => {
    expect(UNS_RECORD_KEY).toBe("token.ANYONE.ANYONE.ANYONE.address");
    const text = unsInstructions(MINE, "mysite.anyone");
    expect(text).toContain("Key:   token.ANYONE.ANYONE.ANYONE.address");
    expect(text).toContain(`Value: ${MINE}`);
    expect(text).toContain("mysite.anyone");
    expect(text).toContain("never connects to your wallet");
  });
  test("works without a name yet", () => {
    expect(unsInstructions(MINE)).toContain("<your-name>.anyone");
  });
});

describe("checkName", () => {
  test("live, other address, or absent", () => {
    expect(checkName(list([{ domain: "mysite.anyone", address: MINE }]), "mysite.anyone", MINE)).toEqual({ state: "live" });
    expect(checkName(list([{ domain: "mysite.anyone", address: OTHER }]), "mysite.anyone", MINE)).toEqual({ state: "other-address", address: OTHER });
    expect(checkName(list([]), "mysite.anyone", MINE)).toEqual({ state: "absent" });
  });
});

describe("waitForName", () => {
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => void (t += ms) };
  }

  test("polls every 2 minutes and stops as soon as the name is live", async () => {
    const c = clock();
    const answers = [list([]), list([]), list([{ domain: "mysite.anyone", address: MINE }])];
    const lines: string[] = [];
    const r = await waitForName({ ...c, fetchList: async () => answers.shift()!, report: (l) => lines.push(l) }, "mysite.anyone", MINE);
    expect(r).toEqual({ state: "live" });
    expect(c.now()).toBe(2 * NAME_POLL_INTERVAL_MS);
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("not on the list yet");
  });

  test("gives up after 30 minutes: 16 checks at 0, 2, ..., 30 minutes", async () => {
    expect(NAME_POLL_INTERVAL_MS).toBe(120_000);
    expect(NAME_POLL_TIMEOUT_MS).toBe(1_800_000);
    const c = clock();
    let fetches = 0;
    const lines: string[] = [];
    const r = await waitForName({ ...c, fetchList: async () => (fetches++, list([])), report: (l) => lines.push(l) }, "mysite.anyone", MINE);
    expect(r).toEqual({ state: "absent" });
    expect(fetches).toBe(16);
    expect(c.now()).toBe(NAME_POLL_TIMEOUT_MS);
    expect(lines.length).toBe(16);
    expect(lines[14]).toContain("Checking again");
    expect(lines[15]).toBe("mysite.anyone is not on the list yet. (30 min)"); // the last line promises no further check
  });

  test("a fetch error is reported and retried, not fatal", async () => {
    const c = clock();
    const lines: string[] = [];
    let n = 0;
    const r = await waitForName(
      {
        ...c,
        fetchList: async () => {
          if (n++ === 0) throw new Error("socks timeout\x1b[2J");
          return list([{ domain: "mysite.anyone", address: MINE }]);
        },
        report: (l) => lines.push(l),
      },
      "mysite.anyone",
      MINE,
    );
    expect(r.state).toBe("live");
    expect(lines[0]).toContain("socks timeout\\x1b[2J"); // sanitised
  });

  test("a record pointing elsewhere is reported each time and returned at the end", async () => {
    const c = clock();
    const lines: string[] = [];
    const r = await waitForName(
      { ...c, fetchList: async () => list([{ domain: "mysite.anyone", address: OTHER }]), report: (l) => lines.push(l) },
      "mysite.anyone",
      MINE,
      { intervalMs: 1000, timeoutMs: 2000 },
    );
    expect(r).toEqual({ state: "other-address", address: OTHER });
    expect(lines[0]).toContain("points to a different address");
  });
});
