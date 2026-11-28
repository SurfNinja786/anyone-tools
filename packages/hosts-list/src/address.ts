import { ed25519 } from "@noble/curves/ed25519";
import { sha3_256 } from "@noble/hashes/sha3";
import { concat, utf8 } from "./bytes";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const VERSION = 0x03;

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Uint8Array | null {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return null;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function checksum(publicKey: Uint8Array, tld: string): Uint8Array {
  return sha3_256(concat(utf8(`.${tld} checksum`), publicKey, Uint8Array.of(VERSION))).slice(0, 2);
}

export function addressFromPublicKey(publicKey: Uint8Array, tld = "anyone"): string {
  if (publicKey.length !== 32) throw new Error("public key must be 32 bytes");
  return `${base32Encode(concat(publicKey, checksum(publicKey, tld), Uint8Array.of(VERSION)))}.${tld}`;
}

/** Returns the Ed25519 public key encoded in a v3 address, or null if the address is malformed
 * or the key is not a valid curve point. */
export function publicKeyFromAddress(address: string, tld = "anyone"): Uint8Array | null {
  const suffix = `.${tld}`;
  if (!address.endsWith(suffix)) return null;
  const label = address.slice(0, -suffix.length);
  if (label.length !== 56) return null;
  const raw = base32Decode(label);
  if (!raw || raw.length !== 35 || raw[34] !== VERSION) return null;
  const publicKey = raw.slice(0, 32);
  const expected = checksum(publicKey, tld);
  if (expected[0] !== raw[32] || expected[1] !== raw[33]) return null;
  try {
    ed25519.Point.fromHex(publicKey);
  } catch {
    return null;
  }
  return publicKey;
}

export function isValidAddress(address: string, tld = "anyone"): boolean {
  return publicKeyFromAddress(address, tld) !== null;
}
