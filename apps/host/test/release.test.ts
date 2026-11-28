import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KEY_HEX_TOKEN,
  KEY_SPKI_TOKEN,
  parsePrivateKeyFile,
  publicKeyHexFromSeed,
  publicKeySpkiBase64,
  renderInstallScript,
  REPO_TOKEN,
  signSums,
} from "../src/release";
import { formatSha256Sums, verifySignature } from "../src/update";
import { RELEASE_PUBLIC_KEY_PLACEHOLDER } from "../src/version";
import { generateKey, signRelease } from "../scripts/sign-release";

const enc = new TextEncoder();
const SEED = new Uint8Array(32).fill(7);
const SEED_HEX = Buffer.from(SEED).toString("hex");
const PUB = Buffer.from(ed25519.getPublicKey(SEED)).toString("hex");
const TEMPLATE = `REPO="${REPO_TOKEN}"\nKEY="${KEY_HEX_TOKEN}"\nSPKI="${KEY_SPKI_TOKEN}"\n# https://github.com/${REPO_TOKEN}\n`;

describe("renderInstallScript", () => {
  test("fills in the repo and both forms of the public key", () => {
    expect(REPO_TOKEN).toBe("__REPO__");
    const out = renderInstallScript(TEMPLATE, "someone/anyone-tools", PUB);
    expect(out).toBe(
      `REPO="someone/anyone-tools"\nKEY="${PUB}"\nSPKI="${publicKeySpkiBase64(PUB)}"\n# https://github.com/someone/anyone-tools\n`,
    );
  });
  test("an unset key is written as UNSET, which install.sh refuses without --skip-signature-check", () => {
    const out = renderInstallScript(TEMPLATE, "a/b", RELEASE_PUBLIC_KEY_PLACEHOLDER);
    expect(out).toContain('KEY="UNSET"');
    expect(out).toContain('SPKI="UNSET"');
  });
  test("refuses a repo that is not owner/name, so nothing odd lands in a shell script", () => {
    expect(() => renderInstallScript(TEMPLATE, 'x"; rm -rf /; "', PUB)).toThrow(/owner\/name/);
    expect(() => renderInstallScript(TEMPLATE, "noslash", PUB)).toThrow(/owner\/name/);
  });
  test("refuses a key that is not 64 lowercase hex digits", () => {
    expect(() => renderInstallScript(TEMPLATE, "a/b", "ab")).toThrow(/64/);
    expect(() => renderInstallScript(TEMPLATE, "a/b", PUB.toUpperCase())).toThrow(/64/);
    expect(() => renderInstallScript(TEMPLATE, "a/b", `${PUB}"`)).toThrow(/64/);
  });
  test("refuses a template without each token", () => {
    expect(() => renderInstallScript("echo hi", "a/b", PUB)).toThrow(/__REPO__/);
    expect(() => renderInstallScript(`${REPO_TOKEN} ${KEY_HEX_TOKEN}`, "a/b", PUB)).toThrow(new RegExp(KEY_SPKI_TOKEN));
    expect(() => renderInstallScript(`${REPO_TOKEN} ${KEY_SPKI_TOKEN}`, "a/b", PUB)).toThrow(new RegExp(KEY_HEX_TOKEN));
  });
});

describe("release keys", () => {
  test("the SPKI form is what openssl prints for the same key", () => {
    // 302a300506032b6570032100 is the fixed DER prefix of an Ed25519 SubjectPublicKeyInfo.
    const der = Buffer.from(publicKeySpkiBase64(PUB), "base64");
    expect(der.length).toBe(44);
    expect(der.subarray(0, 12).toString("hex")).toBe("302a300506032b6570032100");
    expect(der.subarray(12).toString("hex")).toBe(PUB);
  });
  test("a key file is 64 hex digits, with or without a trailing newline", () => {
    expect(parsePrivateKeyFile(`${SEED_HEX}\n`)).toEqual(SEED);
    expect(parsePrivateKeyFile(SEED_HEX)).toEqual(SEED);
    expect(() => parsePrivateKeyFile("abc")).toThrow(/64 hex/);
    expect(() => parsePrivateKeyFile(`${SEED_HEX}00`)).toThrow(/64 hex/);
    expect(() => parsePrivateKeyFile(`-----BEGIN PRIVATE KEY-----\n`)).toThrow(/64 hex/);
  });
  test("publicKeyHexFromSeed matches noble", () => {
    expect(publicKeyHexFromSeed(SEED)).toBe(PUB);
  });
  test("a signature from signSums verifies with update's own check; a tampered SHA256SUMS does not", () => {
    const sums = enc.encode(formatSha256Sums([{ name: "anyone-host-linux-amd64", bytes: enc.encode("bin") }]));
    const sig = signSums(sums, SEED);
    expect(sig.length).toBe(64);
    expect(verifySignature(sums, sig, PUB)).toBe(true);
    const tampered = sums.slice();
    tampered[0] = tampered[0] === 0x61 ? 0x62 : 0x61;
    expect(verifySignature(tampered, sig, PUB)).toBe(false);
    expect(verifySignature(sums, sig, publicKeyHexFromSeed(new Uint8Array(32).fill(8)))).toBe(false);
  });
});

describe("sign-release script", () => {
  let dir = "";
  let dist = "";
  let keyFile = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "anyone-host-sign-"));
    dist = join(dir, "dist");
    await mkdir(dist);
    keyFile = join(dir, "test-release.key");
    await writeFile(keyFile, `${SEED_HEX}\n`, { mode: 0o600 });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const quiet = () => {};

  test("signs dist/SHA256SUMS and writes the raw 64-byte SHA256SUMS.sig", async () => {
    const sums = formatSha256Sums([{ name: "install.sh", bytes: enc.encode("#!/bin/sh\n") }]);
    await writeFile(join(dist, "SHA256SUMS"), sums);
    await signRelease({ keyFile, distDir: dist, expectedPublicKey: PUB, out: quiet });
    const sig = new Uint8Array(await readFile(join(dist, "SHA256SUMS.sig")));
    expect(sig.length).toBe(64);
    expect(verifySignature(enc.encode(sums), sig, PUB)).toBe(true);
  });

  test("refuses a key whose public half is not RELEASE_PUBLIC_KEY", async () => {
    const other = publicKeyHexFromSeed(new Uint8Array(32).fill(8));
    await expect(signRelease({ keyFile, distDir: dist, expectedPublicKey: other, out: quiet })).rejects.toThrow(/does not match RELEASE_PUBLIC_KEY/);
  });

  test("refuses while RELEASE_PUBLIC_KEY is unset", async () => {
    await expect(
      signRelease({ keyFile, distDir: dist, expectedPublicKey: RELEASE_PUBLIC_KEY_PLACEHOLDER, out: quiet }),
    ).rejects.toThrow(/RELEASE_PUBLIC_KEY is unset/);
  });

  test("refuses a key file that other users can read", async () => {
    const loose = join(dir, "loose.key");
    await writeFile(loose, SEED_HEX);
    await chmod(loose, 0o644);
    await expect(signRelease({ keyFile: loose, distDir: dist, expectedPublicKey: PUB, out: quiet })).rejects.toThrow(/chmod 600/);
  });

  test("refuses when dist has no SHA256SUMS", async () => {
    const empty = join(dir, "empty");
    await mkdir(empty);
    await expect(signRelease({ keyFile, distDir: empty, expectedPublicKey: PUB, out: quiet })).rejects.toThrow(/SHA256SUMS/);
  });

  test("generateKey writes a 0600 key file and returns its public key", async () => {
    const lines: string[] = [];
    const file = join(dir, "new.key");
    const pub = await generateKey({ keyFile: file, repoRoot: join(dir, "repo"), out: (l) => lines.push(l) });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const seed = parsePrivateKeyFile(await readFile(file, "utf8"));
    expect(publicKeyHexFromSeed(seed)).toBe(pub);
    expect(lines.join("\n")).toContain(`export const RELEASE_PUBLIC_KEY = "${pub}";`);
  });

  test("generateKey never overwrites a file", async () => {
    const file = join(dir, "exists.key");
    await writeFile(file, "keep", { mode: 0o600 });
    await expect(generateKey({ keyFile: file, repoRoot: join(dir, "repo"), out: quiet })).rejects.toThrow(/already exists/);
    expect(await readFile(file, "utf8")).toBe("keep");
  });

  test("generateKey refuses a path inside the repository", async () => {
    const repo = join(dir, "repo");
    await mkdir(join(repo, "sub"), { recursive: true });
    await expect(generateKey({ keyFile: join(repo, "sub/release.key"), repoRoot: repo, out: quiet })).rejects.toThrow(/outside the repository/);
    expect(await Bun.file(join(repo, "sub/release.key")).exists()).toBe(false);
  });
});
