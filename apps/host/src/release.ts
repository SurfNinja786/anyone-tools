// Release-time helpers for the build and sign scripts. Nothing here is part of the compiled CLI.
import { ed25519 } from "@noble/curves/ed25519";
import { sha256Hex } from "./hash";
import { RELEASE_PUBLIC_KEY_PLACEHOLDER, REPO_PLACEHOLDER } from "./version";

export const REPO_TOKEN = "__REPO__";
/** The release key as 64 hex digits, shown to the owner by install.sh. */
export const KEY_HEX_TOKEN = "__RELEASE_PUBLIC_KEY_HEX__";
/** The same key as a base64 SubjectPublicKeyInfo, the body of the PEM file openssl reads. */
export const KEY_SPKI_TOKEN = "__RELEASE_PUBLIC_KEY_SPKI__";

const REPO_SHAPE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const KEY_HEX = /^[0-9a-f]{64}$/;
/** DER prefix of an Ed25519 SubjectPublicKeyInfo (RFC 8410); the 32 key bytes follow. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * The release-time values in version.ts that still hold their placeholder, one sentence each.
 * build.ts refuses a release build while this is not empty (a --dev build only warns), and
 * sign-release.ts refuses to sign.
 */
export function placeholderProblems(repo: string, publicKeyHex: string): string[] {
  const problems: string[] = [];
  if (repo === REPO_PLACEHOLDER) problems.push(`REPO in apps/host/src/version.ts is still "${REPO_PLACEHOLDER}".`);
  if (publicKeyHex === RELEASE_PUBLIC_KEY_PLACEHOLDER) {
    problems.push(`RELEASE_PUBLIC_KEY in apps/host/src/version.ts is still "${RELEASE_PUBLIC_KEY_PLACEHOLDER}".`);
  }
  return problems;
}

export function publicKeySpkiBase64(publicKeyHex: string): string {
  if (!KEY_HEX.test(publicKeyHex)) throw new Error("a release public key must be 64 lowercase hex digits");
  return Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]).toString("base64");
}

/**
 * The release key's fingerprint: the SHA-256 of its 32 raw bytes, as 64 hex digits. install.sh
 * prints the same value (its key_fingerprint takes the raw bytes from openssl), and sign-release.ts
 * prints it for the README, so an owner can check the key inside a downloaded install.sh.
 */
export function releaseKeyFingerprint(publicKeyHex: string): string {
  if (!KEY_HEX.test(publicKeyHex)) throw new Error("a release public key must be 64 lowercase hex digits");
  return sha256Hex(new Uint8Array(Buffer.from(publicKeyHex, "hex")));
}

/**
 * install.sh is kept in the repo with tokens; the build fills in REPO and RELEASE_PUBLIC_KEY from
 * version.ts. An unset key is written as UNSET, which install.sh always refuses (only a --dev
 * build can have one).
 */
export function renderInstallScript(template: string, repo: string, publicKeyHex: string): string {
  if (!REPO_SHAPE.test(repo)) throw new Error(`REPO must look like owner/name, got ${JSON.stringify(repo.slice(0, 80))}`);
  const unset = publicKeyHex === RELEASE_PUBLIC_KEY_PLACEHOLDER;
  if (!unset && !KEY_HEX.test(publicKeyHex)) {
    throw new Error(`RELEASE_PUBLIC_KEY must be 64 lowercase hex digits or ${RELEASE_PUBLIC_KEY_PLACEHOLDER}`);
  }
  for (const token of [REPO_TOKEN, KEY_HEX_TOKEN, KEY_SPKI_TOKEN]) {
    if (!template.includes(token)) throw new Error(`the install.sh template has no ${token} token`);
  }
  return template
    .replaceAll(REPO_TOKEN, repo)
    .replaceAll(KEY_HEX_TOKEN, unset ? RELEASE_PUBLIC_KEY_PLACEHOLDER : publicKeyHex)
    .replaceAll(KEY_SPKI_TOKEN, unset ? RELEASE_PUBLIC_KEY_PLACEHOLDER : publicKeySpkiBase64(publicKeyHex));
}

/** A release private key file: the 32-byte Ed25519 seed as 64 hex digits, optionally with a newline. */
export function parsePrivateKeyFile(text: string): Uint8Array {
  const t = text.replace(/\r?\n$/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(t)) throw new Error("the key file must hold exactly 64 hex digits (a 32-byte Ed25519 seed)");
  return new Uint8Array(Buffer.from(t, "hex"));
}

export function publicKeyHexFromSeed(seed: Uint8Array): string {
  return Buffer.from(ed25519.getPublicKey(seed)).toString("hex");
}

/** The raw 64-byte Ed25519 signature over the exact SHA256SUMS bytes (what SHA256SUMS.sig holds). */
export function signSums(sums: Uint8Array, seed: Uint8Array): Uint8Array {
  return ed25519.sign(sums, seed);
}
