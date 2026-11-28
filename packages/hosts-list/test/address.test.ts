import { ed25519 } from "@noble/curves/ed25519";
import { describe, expect, test } from "bun:test";
import {
  addressFromPublicKey,
  base32Decode,
  base32Encode,
  isValidAddress,
  publicKeyFromAddress,
} from "../src/address";

const LIVE1 = "gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone";
const ANONDROP = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone";

describe("address", () => {
  test("base32 round-trips", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255, 7]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
  });

  test("base32Decode rejects characters outside the alphabet", () => {
    expect(base32Decode("abc1")).toBeNull();
    expect(base32Decode("ABC")).toBeNull();
  });

  test("real addresses are valid", () => {
    expect(isValidAddress(LIVE1)).toBe(true);
    expect(isValidAddress(ANONDROP)).toBe(true);
  });

  test("publicKeyFromAddress returns 32 bytes and round-trips", () => {
    const pk = publicKeyFromAddress(LIVE1);
    expect(pk).not.toBeNull();
    expect(pk!.length).toBe(32);
    expect(addressFromPublicKey(pk!)).toBe(LIVE1);
  });

  test("a single changed character fails the checksum", () => {
    const bad = "h" + LIVE1.slice(1);
    expect(isValidAddress(bad)).toBe(false);
  });

  test("wrong length, wrong tld, empty are invalid", () => {
    expect(isValidAddress(LIVE1.slice(2))).toBe(false);
    expect(isValidAddress(LIVE1.replace(".anyone", ".onion"))).toBe(false);
    expect(isValidAddress("")).toBe(false);
  });

  test("checksum depends on tld: same key under .onion differs", () => {
    const pk = publicKeyFromAddress(LIVE1)!;
    const onion = addressFromPublicKey(pk, "onion");
    expect(onion.slice(0, 51)).toBe(LIVE1.slice(0, 51)); // first 255 bits = pubkey only
    expect(onion.slice(0, 56)).not.toBe(LIVE1.slice(0, 56)); // checksum differs
  });

  test("an address whose key bytes are not a curve point is invalid", () => {
    const outOfRange = new Uint8Array(32).fill(0xff); // y >= p
    const offCurve = new Uint8Array(32);
    offCurve[0] = 2; // y = 2 has no matching x on the curve
    for (const bytes of [outOfRange, offCurve]) {
      expect(() => ed25519.Point.fromHex(bytes)).toThrow();
      const addr = addressFromPublicKey(bytes);
      expect(isValidAddress(addr)).toBe(false);
      expect(publicKeyFromAddress(addr)).toBeNull();
    }
  });
});
