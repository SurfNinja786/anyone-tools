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
});
