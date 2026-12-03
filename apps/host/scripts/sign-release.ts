// Signs dist/SHA256SUMS with the offline release key and writes dist/SHA256SUMS.sig.
//
//   Make the key pair once (keep the file OFF this repository, e.g. on an encrypted USB stick):
//     bun apps/host/scripts/sign-release.ts --generate /media/usb/anyone-host-release.key
//   Sign a build (after `bun apps/host/scripts/build.ts`):
//     bun apps/host/scripts/sign-release.ts --key /media/usb/anyone-host-release.key
//
// The key file holds the 32-byte Ed25519 seed as 64 hex digits, mode 0600. Signing refuses a key
// whose public half is not RELEASE_PUBLIC_KEY in apps/host/src/version.ts, and checks the new
// signature with the same function `anyone-host update` uses before writing it.
import { randomBytes } from "node:crypto";
import { open, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "../src/hash";
import { parsePrivateKeyFile, publicKeyHexFromSeed, releaseKeyFingerprint, signSums } from "../src/release";
import { SIGNATURE_ASSET, verifySignature } from "../src/update";
import { RELEASE_PUBLIC_KEY, RELEASE_PUBLIC_KEY_PLACEHOLDER, REPO, REPO_PLACEHOLDER } from "../src/version";

const REPO_ROOT = join(import.meta.dir, "../../..");
const DIST = join(REPO_ROOT, "dist");

export interface SignOptions {
  keyFile: string;
  distDir: string;
  expectedPublicKey: string;
  /** REPO from version.ts: signing refuses while it is the placeholder. */
  repo: string;
  out: (line: string) => void;
}

export async function signRelease(o: SignOptions): Promise<void> {
  if (o.expectedPublicKey === RELEASE_PUBLIC_KEY_PLACEHOLDER) {
    throw new Error("RELEASE_PUBLIC_KEY is unset in apps/host/src/version.ts; set it to the key's public half first (--generate prints it)");
  }
  if (o.repo === REPO_PLACEHOLDER) {
    throw new Error(`REPO is still "${REPO_PLACEHOLDER}" in apps/host/src/version.ts; set it to the real owner/name, rebuild, then sign`);
  }
  const mode = (await stat(o.keyFile)).mode & 0o777;
  if (mode & 0o077) throw new Error(`${o.keyFile} can be read by other users (mode ${mode.toString(8)}); run chmod 600 on it first`);
  const seed = parsePrivateKeyFile(await readFile(o.keyFile, "utf8"));
  const pub = publicKeyHexFromSeed(seed);
  if (pub !== o.expectedPublicKey) {
    throw new Error(`this key's public half (${pub}) does not match RELEASE_PUBLIC_KEY (${o.expectedPublicKey}); wrong key file?`);
  }
  const sumsPath = join(o.distDir, "SHA256SUMS");
  let sums: Uint8Array;
  try {
    sums = new Uint8Array(await readFile(sumsPath));
  } catch {
    throw new Error(`${sumsPath} is missing; run the build first`);
  }
  const installPath = join(o.distDir, "install.sh");
  let install: Uint8Array;
  try {
    install = new Uint8Array(await readFile(installPath));
  } catch {
    throw new Error(`${installPath} is missing; run the build first`);
  }
  const sig = signSums(sums, seed);
  if (!verifySignature(sums, sig, o.expectedPublicKey)) throw new Error("the new signature does not verify; nothing was written");
  await writeFile(join(o.distDir, SIGNATURE_ASSET), sig);
  o.out(`Signed ${sumsPath} with key ${pub}: wrote ${join(o.distDir, SIGNATURE_ASSET)} (64 bytes).`);
  o.out("");
  o.out("Copy these two lines into the release notes and the install section of docs/host/README.md:");
  o.out(`Installer SHA-256: ${sha256Hex(install)}`);
  o.out(`Release key fingerprint: ${releaseKeyFingerprint(pub)}`);
}

export interface GenerateOptions {
  keyFile: string;
  repoRoot: string;
  out: (line: string) => void;
}

/** True when `p` is `root` or below it. */
function inside(root: string, p: string): boolean {
  const r = relative(root, p);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

/** Writes a new key file (exclusive, 0600) outside the repository and returns its public key hex. */
export async function generateKey(o: GenerateOptions): Promise<string> {
  const target = resolve(o.keyFile);
  // Compare real paths, so a symlinked folder cannot place the key inside the repository.
  const folder = await realpath(dirname(target));
  const repo = await realpath(o.repoRoot).catch(() => resolve(o.repoRoot));
  if (inside(repo, folder) || inside(resolve(o.repoRoot), target)) {
    throw new Error(`refusing to write the private key inside the repository (${repo}); choose a path outside the repository`);
  }
  const seed = new Uint8Array(randomBytes(32));
  let fh;
  try {
    fh = await open(target, "wx", 0o600);
  } catch (e) {
    if ((e as { code?: string }).code === "EEXIST") throw new Error(`${target} already exists; never overwrite a release key`);
    throw e;
  }
  try {
    await fh.chmod(0o600);
    await fh.writeFile(`${Buffer.from(seed).toString("hex")}\n`);
    await fh.sync();
  } finally {
    await fh.close();
  }
  const pub = publicKeyHexFromSeed(seed);
  o.out(`Wrote the private key to ${target} (mode 600). Back it up offline; losing it means every user must reinstall by hand.`);
  o.out("Paste this line into apps/host/src/version.ts:");
  o.out(`export const RELEASE_PUBLIC_KEY = "${pub}";`);
  return pub;
}

const USAGE = "usage: bun apps/host/scripts/sign-release.ts --key <file> [--dist <dir>] | --generate <file>";

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const out = (l: string) => console.log(l);
  try {
    const gen = value("--generate");
    const key = value("--key");
    if (gen) await generateKey({ keyFile: gen, repoRoot: REPO_ROOT, out });
    else if (key) await signRelease({ keyFile: key, distDir: value("--dist") ?? DIST, expectedPublicKey: RELEASE_PUBLIC_KEY, repo: REPO, out });
    else {
      console.error(USAGE);
      process.exit(2);
    }
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exit(1);
  }
}
