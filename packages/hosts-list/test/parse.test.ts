import { describe, expect, test } from "bun:test";
import { parseHostsDocument } from "../src/parse";
import { HostsListError } from "../src/errors";

const fixture = await Bun.file(new URL("./fixtures/hosts-2026-11-27.txt", import.meta.url)).text();

function parseError(text: string): HostsListError {
  try {
    parseHostsDocument(text);
  } catch (e) {
    if (e instanceof HostsListError) return e;
    throw e;
  }
  throw new Error("expected parse to throw");
}

describe("parseHostsDocument", () => {
  test("parses the real fixture", () => {
    const doc = parseHostsDocument(fixture);
    expect(doc.published.toISOString()).toBe("2026-11-27T23:25:34.000Z");
    expect(doc.validUntil.toISOString()).toBe("2026-11-28T23:25:34.000Z");
    expect(doc.entries.length).toBe(11);
    expect(doc.entries[0]).toEqual({
      domain: "anondrop.anyone",
      address: "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone",
    });
    expect(doc.digestHex).toBe("1d96ca2cf687c827e4133dc6c6c4cc05b4aa6af6d22ed6391afadd055d13158e");
    expect(doc.signer).toBe("gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone");
    expect(doc.signature.length).toBe(64);
    expect(doc.signedRegion.endsWith(`anyone-hosts-signature ${doc.signer}\n`)).toBe(true);
    expect(doc.signedRegion.startsWith("anyone-hosts-version 1\n")).toBe(true);
    expect(doc.mappingBlock.split("\n").length).toBe(11);
    expect(doc.mappingBlock.endsWith("\n")).toBe(false);
  });

  test("accepts a missing trailing newline after END", () => {
    expect(parseHostsDocument(fixture.trimEnd()).entries.length).toBe(11);
  });

  test("parses an empty mapping block", () => {
    const empty = fixture.replace(/\n\n[\s\S]*?\n\nanyone-hosts-digest/, "\n\n\nanyone-hosts-digest");
    const doc = parseHostsDocument(empty);
    expect(doc.entries).toEqual([]);
    expect(doc.mappingBlock).toBe("");
  });

  test("rejects wrong version and unsigned status", () => {
    expect(parseError(fixture.replace("anyone-hosts-version 1", "anyone-hosts-version 2")).code).toBe("parse");
    expect(parseError(fixture.replace("status signed", "status unsigned")).code).toBe("parse");
  });

  test("rejects truncated signature footer", () => {
    expect(parseError(fixture.replace("-----END SIGNATURE-----", "-----END SIGNATURE----")).code).toBe("parse");
  });

  test("rejects malformed mapping line", () => {
    expect(parseError(fixture.replace("anondrop.anyone c2u", "anondrop.anyonec2u")).code).toBe("parse");
  });

  test("rejects legacy unsigned format", () => {
    expect(parseError("anondrop.anyone c2ufao.anyone\n").code).toBe("parse");
  });

  test("rejects timestamps that would roll over", () => {
    for (const ts of ["2026-02-31 00:00:00", "2026-11-27 24:00:00", "2026-11-27 23:60:00", "2026-13-01 00:00:00"]) {
      const err = parseError(fixture.replace("published 2026-11-27 23:25:34", `published ${ts}`));
      expect(err.code).toBe("parse");
      expect(err.message).toContain("bad timestamp");
    }
  });
});
