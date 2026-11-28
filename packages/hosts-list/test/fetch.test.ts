import { describe, expect, test } from "bun:test";
import { fetchVerifiedHostsList } from "../src/fetch";
import { HostsListError } from "../src/errors";
import { makeSignedDoc } from "./helpers/sign";

const now = () => new Date("2026-11-27T12:00:00Z");
const doc = makeSignedDoc({
  mappings: ["good.anyone c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone"],
  published: new Date("2026-11-27T00:00:00Z"),
  validUntil: new Date("2026-11-28T00:00:00Z"),
});
const SIGNERS = ["a.anyone", "b.anyone", doc.signer];

describe("fetchVerifiedHostsList", () => {
  test("falls through unreachable signers to a working one", async () => {
    const calls: string[] = [];
    const get = async (host: string, path: string) => {
      calls.push(`${host}${path}`);
      if (host !== doc.signer) throw new Error("unreachable");
      return { status: 200, body: doc.text, ms: 5 };
    };
    const v = await fetchVerifiedHostsList({ get, now }, SIGNERS);
    expect(v.entries.length).toBe(1);
    expect(calls).toEqual(["a.anyone/tld/anyone", "b.anyone/tld/anyone", `${doc.signer}/tld/anyone`]);
  });

  test("non-200 counts as failure", async () => {
    const get = async () => ({ status: 503, body: "", ms: 1 });
    const err = await fetchVerifiedHostsList({ get, now }, SIGNERS).catch((e) => e);
    expect(err).toBeInstanceOf(HostsListError);
    expect(err.code).toBe("fetch");
  });

  test("surfaces tamper code when every signer serves a bad document", async () => {
    const tampered = doc.text.replace("good.anyone", "evil.anyone");
    const get = async () => ({ status: 200, body: tampered, ms: 1 });
    const err = await fetchVerifiedHostsList({ get, now }, [doc.signer]).catch((e) => e);
    expect(err.code).toBe("digest");
  });

  describe("keeps the most serious error across signers", () => {
    const mk = (seed: number, validUntil: string) =>
      makeSignedDoc({
        mappings: ["good.anyone c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone"],
        published: new Date("2026-11-26T00:00:00Z"),
        validUntil: new Date(validUntil),
        seed: new Uint8Array(32).fill(seed),
      });
    const a = mk(1, "2026-11-28T00:00:00Z");
    const b = mk(2, "2026-11-27T06:00:00Z"); // expired at `now`
    const aExpired = mk(1, "2026-11-27T06:00:00Z");
    const bValid = mk(2, "2026-11-28T00:00:00Z");
    const tamper = (t: string) => t.replace("good.anyone", "evil.anyone");
    const pinned = [a.signer, b.signer];

    const run = (bodies: Record<string, string>) =>
      fetchVerifiedHostsList(
        { get: async (host) => ({ status: 200, body: bodies[host]!, ms: 1 }), now },
        pinned,
      ).catch((e) => e);

    test("tampered then expired: digest", async () => {
      const err = await run({ [a.signer]: tamper(a.text), [b.signer]: b.text });
      expect(err).toBeInstanceOf(HostsListError);
      expect(err.code).toBe("digest");
    });

    test("expired then tampered: digest", async () => {
      const err = await run({ [a.signer]: aExpired.text, [b.signer]: tamper(bValid.text) });
      expect(err.code).toBe("digest");
    });

    test("parse outranks expired", async () => {
      const err = await run({ [a.signer]: "garbage", [b.signer]: b.text });
      expect(err.code).toBe("parse");
    });

    test("expired outranks a later fetch failure", async () => {
      const err = await fetchVerifiedHostsList(
        {
          get: async (host) => {
            if (host === a.signer) return { status: 200, body: aExpired.text, ms: 1 };
            throw new Error("unreachable");
          },
          now,
        },
        pinned,
      ).catch((e) => e);
      expect(err.code).toBe("expired");
    });
  });

  test("tampered then good: succeeds and reports the tampered signer in rejected", async () => {
    const bad = makeSignedDoc({
      mappings: ["good.anyone c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone"],
      published: new Date("2026-11-27T00:00:00Z"),
      validUntil: new Date("2026-11-28T00:00:00Z"),
      seed: new Uint8Array(32).fill(3),
    });
    const bodies: Record<string, string> = {
      [bad.signer]: bad.text.replace("good.anyone", "evil.anyone"),
      [doc.signer]: doc.text,
    };
    const v = await fetchVerifiedHostsList(
      { get: async (host) => ({ status: 200, body: bodies[host]!, ms: 1 }), now },
      [bad.signer, doc.signer],
    );
    expect(v.signer).toBe(doc.signer);
    expect(v.rejected).toEqual([{ signer: bad.signer, code: "digest", message: "mapping block digest mismatch" }]);
  });

  test("unreachable signers are not reported as rejected", async () => {
    const get = async (host: string) => {
      if (host !== doc.signer) throw new Error("unreachable");
      return { status: 200, body: doc.text, ms: 5 };
    };
    const v = await fetchVerifiedHostsList({ get, now }, SIGNERS);
    expect(v.rejected).toEqual([]);
  });

  test("non-Error throws are stringified", async () => {
    const get = async () => {
      throw "socks said no";
    };
    const err = await fetchVerifiedHostsList({ get, now }, [doc.signer]).catch((e) => e);
    expect(err.code).toBe("fetch");
    expect(err.message).toContain("socks said no");
  });
});
