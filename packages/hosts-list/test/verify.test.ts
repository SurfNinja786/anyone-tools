import { describe, expect, test } from "bun:test";
import { parseHostsDocument } from "../src/parse";
import { verifyHostsDocument } from "../src/verify";
import { HostsListError } from "../src/errors";
import { LIVE_SIGNERS } from "../src/signers";
import { makeSignedDoc } from "./helpers/sign";

const fixture = await Bun.file(new URL("./fixtures/hosts-2026-11-27.txt", import.meta.url)).text();
const BEFORE_EXPIRY = new Date("2026-11-28T00:00:00Z");
const AFTER_EXPIRY = new Date("2026-11-29T00:00:00Z");
const VALID_ADDR = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone";

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof HostsListError) return e.code;
    throw e;
  }
  return "no-error";
}

describe("verifyHostsDocument", () => {
  test("accepts the real signed list", () => {
    const v = verifyHostsDocument(parseHostsDocument(fixture), { pinnedSigners: LIVE_SIGNERS, now: BEFORE_EXPIRY });
    expect(v.entries.length).toBe(11);
    expect(v.dropped).toEqual([]);
    expect(v.signer).toBe(LIVE_SIGNERS[0]);
  });

  test("rejects a changed mapping (digest)", () => {
    const t = fixture.replace("anondrop.anyone", "anondrap.anyone");
    expect(code(() => verifyHostsDocument(parseHostsDocument(t), { pinnedSigners: LIVE_SIGNERS, now: BEFORE_EXPIRY }))).toBe("digest");
  });

  test("rejects a changed header (signature)", () => {
    const t = fixture.replace("published 2026-11-27 23:25:34", "published 2026-11-27 23:25:35");
    expect(code(() => verifyHostsDocument(parseHostsDocument(t), { pinnedSigners: LIVE_SIGNERS, now: BEFORE_EXPIRY }))).toBe("signature");
  });

  test("rejects unpinned signer", () => {
    expect(code(() => verifyHostsDocument(parseHostsDocument(fixture), { pinnedSigners: [], now: BEFORE_EXPIRY }))).toBe("signer");
  });

  test("rejects expired list", () => {
    expect(code(() => verifyHostsDocument(parseHostsDocument(fixture), { pinnedSigners: LIVE_SIGNERS, now: AFTER_EXPIRY }))).toBe("expired");
  });

  test("drops malformed entries but keeps valid ones", () => {
    const { text, signer } = makeSignedDoc({
      mappings: [`good.anyone ${VALID_ADDR}`, "bad.anyone notanaddress.anyone", `wrongtld.com ${VALID_ADDR}`],
      published: new Date("2026-11-27T00:00:00Z"),
      validUntil: new Date("2026-11-28T00:00:00Z"),
    });
    const v = verifyHostsDocument(parseHostsDocument(text), { pinnedSigners: [signer], now: new Date("2026-11-27T12:00:00Z") });
    expect(v.entries).toEqual([{ domain: "good.anyone", address: VALID_ADDR }]);
    expect(v.dropped.map((d) => d.domain).sort()).toEqual(["bad.anyone", "wrongtld.com"]);
  });

  test("helper-signed doc with an empty list verifies", () => {
    const { text, signer } = makeSignedDoc({
      mappings: [],
      published: new Date("2026-11-27T00:00:00Z"),
      validUntil: new Date("2026-11-28T00:00:00Z"),
    });
    const v = verifyHostsDocument(parseHostsDocument(text), { pinnedSigners: [signer], now: new Date("2026-11-27T12:00:00Z") });
    expect(v.entries).toEqual([]);
  });
});
