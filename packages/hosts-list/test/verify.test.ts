import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { describe, expect, test } from "bun:test";
import { publicKeyFromAddress } from "../src/address";
import { parseHostsDocument } from "../src/parse";
import { verifyHostsDocument } from "../src/verify";
import { HostsListError } from "../src/errors";
import { LIVE_SIGNERS } from "../src/signers";
import { makeSignedDoc } from "./helpers/sign";
import { DOMAIN_PATTERN } from "../src/index";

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

  test("keeps the first occurrence of a duplicate domain and drops the rest", () => {
    const OTHER_ADDR = "2ddeukfs4rfnnmzm2dvjgnqui5labcyzgxzpdyfrkfcwfyd6hgw323ad.anyone";
    const { text, signer } = makeSignedDoc({
      // makeSignedDoc sorts the block, so the OTHER_ADDR line comes first.
      mappings: [`dup.anyone ${VALID_ADDR}`, `dup.anyone ${OTHER_ADDR}`, `solo.anyone ${VALID_ADDR}`],
      published: new Date("2026-11-27T00:00:00Z"),
      validUntil: new Date("2026-11-28T00:00:00Z"),
    });
    const doc = parseHostsDocument(text);
    expect(doc.entries[0]).toEqual({ domain: "dup.anyone", address: OTHER_ADDR });
    const v = verifyHostsDocument(doc, { pinnedSigners: [signer], now: new Date("2026-11-27T12:00:00Z") });
    expect(v.entries).toEqual([
      { domain: "dup.anyone", address: OTHER_ADDR },
      { domain: "solo.anyone", address: VALID_ADDR },
    ]);
    expect(v.dropped).toEqual([{ domain: "dup.anyone", address: VALID_ADDR }]);
  });

  test("drops domains that do not match the strict DNS pattern", () => {
    const long254 = `${"a".repeat(63)}.`.repeat(3) + `${"b".repeat(55)}.anyone`;
    const long253 = `${"a".repeat(63)}.`.repeat(3) + `${"b".repeat(54)}.anyone`;
    expect(long254.length).toBe(254);
    expect(long253.length).toBe(253);
    const bad = [
      "evil.com/x?.anyone",
      "evil.com#.anyone",
      "user@evil.com#.anyone",
      "UPPER.anyone",
      "-bad.anyone",
      long254,
      "evil\u202Egood.anyone",
    ];
    const good = ["good.anyone", "dns-live-1.anyone.anyone", long253];
    const { text, signer } = makeSignedDoc({
      mappings: [...bad, ...good].map((d) => `${d} ${VALID_ADDR}`),
      published: new Date("2026-11-27T00:00:00Z"),
      validUntil: new Date("2026-11-28T00:00:00Z"),
    });
    const v = verifyHostsDocument(parseHostsDocument(text), { pinnedSigners: [signer], now: new Date("2026-11-27T12:00:00Z") });
    expect(v.entries.map((e) => e.domain).sort()).toEqual([...good].sort());
    expect(v.dropped.map((d) => d.domain).sort()).toEqual([...bad].sort());
  });

  test("DOMAIN_PATTERN is exported from the package index", () => {
    expect(DOMAIN_PATTERN.test("good.anyone")).toBe(true);
    expect(DOMAIN_PATTERN.test("evil.com#.anyone")).toBe(false);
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

  test("signature covers the mappings: changed mapping with recomputed digest (signature)", () => {
    const original = parseHostsDocument(fixture);
    const block = original.mappingBlock.replace("anondrop.anyone", "anondrap.anyone");
    expect(block).not.toBe(original.mappingBlock);
    const t = fixture
      .replace("anondrop.anyone", "anondrap.anyone")
      .replace(original.digestHex, bytesToHex(sha256(new TextEncoder().encode(block))));
    const doc = parseHostsDocument(t);
    expect(doc.mappingBlock).toBe(block);
    expect(code(() => verifyHostsDocument(doc, { pinnedSigners: LIVE_SIGNERS, now: BEFORE_EXPIRY }))).toBe("signature");
  });

  test("swapping the signer line to another pinned signer (signature)", () => {
    const t = fixture.replace(`anyone-hosts-signature ${LIVE_SIGNERS[0]}`, `anyone-hosts-signature ${LIVE_SIGNERS[1]}`);
    const doc = parseHostsDocument(t);
    expect(doc.signer).toBe(LIVE_SIGNERS[1]);
    expect(code(() => verifyHostsDocument(doc, { pinnedSigners: LIVE_SIGNERS, now: BEFORE_EXPIRY }))).toBe("signature");
  });

  test("helper doc with its signer swapped to a pinned key the helper does not own (signature)", () => {
    const { text, signer } = makeSignedDoc({
      mappings: [`good.anyone ${VALID_ADDR}`],
      published: new Date("2026-11-27T00:00:00Z"),
      validUntil: new Date("2026-11-28T00:00:00Z"),
    });
    expect(signer).not.toBe(VALID_ADDR);
    const doc = parseHostsDocument(text.replace(`anyone-hosts-signature ${signer}`, `anyone-hosts-signature ${VALID_ADDR}`));
    expect(doc.signer).toBe(VALID_ADDR);
    expect(
      code(() => verifyHostsDocument(doc, { pinnedSigners: [VALID_ADDR], now: new Date("2026-11-27T12:00:00Z") })),
    ).toBe("signature");
  });

  test("a signature whose R is not a valid point (signature)", () => {
    const bogus = new Uint8Array(64);
    bogus.fill(0xff, 0, 32); // R: y >= p, not a canonical point encoding
    const original = parseHostsDocument(fixture);
    const pk = publicKeyFromAddress(original.signer)!;
    let rejected = false;
    try {
      rejected = !ed25519.verify(bogus, new Uint8Array(1), pk);
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    const b64 = Buffer.from(bogus).toString("base64");
    const t = fixture.replace(/-----BEGIN SIGNATURE-----\n[\s\S]*?-----END SIGNATURE-----/, `-----BEGIN SIGNATURE-----\n${b64}\n-----END SIGNATURE-----`);
    const doc = parseHostsDocument(t);
    expect(Array.from(doc.signature)).toEqual(Array.from(bogus));
    expect(code(() => verifyHostsDocument(doc, { pinnedSigners: LIVE_SIGNERS, now: BEFORE_EXPIRY }))).toBe("signature");
  });

  test("rejects a list published in the future (bounds)", () => {
    const { text, signer } = makeSignedDoc({
      mappings: [`good.anyone ${VALID_ADDR}`],
      published: new Date("2026-11-27T13:00:00Z"),
      validUntil: new Date("2026-11-28T00:00:00Z"),
    });
    const doc = parseHostsDocument(text);
    expect(code(() => verifyHostsDocument(doc, { pinnedSigners: [signer], now: new Date("2026-11-27T12:00:00Z") }))).toBe("bounds");
  });

  test("rejects a validity window over 7 days (bounds)", () => {
    const { text, signer } = makeSignedDoc({
      mappings: [`good.anyone ${VALID_ADDR}`],
      published: new Date("2026-11-27T00:00:00Z"),
      validUntil: new Date("2026-12-05T00:00:00Z"),
    });
    const doc = parseHostsDocument(text);
    expect(code(() => verifyHostsDocument(doc, { pinnedSigners: [signer], now: new Date("2026-11-27T12:00:00Z") }))).toBe("bounds");
  });

  describe("bounds edges", () => {
    const NOW = new Date("2026-11-27T12:00:00Z");
    const S = 1000;
    const MIN = 60 * S;
    const DAY = 86_400 * S;
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    const verifyAt = (published: Date, validUntil: Date) => {
      const { text, signer } = makeSignedDoc({ mappings: [`good.anyone ${VALID_ADDR}`], published, validUntil });
      return () => verifyHostsDocument(parseHostsDocument(text), { pinnedSigners: [signer], now: NOW });
    };

    test("published exactly now + 5min passes; now + 5min + 1s fails", () => {
      expect(code(verifyAt(at(5 * MIN), at(DAY)))).toBe("no-error");
      expect(code(verifyAt(at(5 * MIN + S), at(DAY)))).toBe("bounds");
    });

    test("the future-published message names the local clock", () => {
      expect(verifyAt(at(5 * MIN + S), at(DAY))).toThrow(`(local clock ${NOW.toISOString()} may be behind)`);
    });

    test("a window of exactly 7 days passes; 7 days + 1s fails", () => {
      expect(code(verifyAt(at(0), at(7 * DAY)))).toBe("no-error");
      expect(code(verifyAt(at(0), at(7 * DAY + S)))).toBe("bounds");
    });

    test("validUntil before published fails (bounds)", () => {
      expect(code(verifyAt(at(4 * MIN), at(2 * MIN)))).toBe("bounds");
      expect(code(verifyAt(at(0), at(-1 * MIN)))).toBe("bounds");
    });
  });
});
