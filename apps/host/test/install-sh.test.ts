import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/hash";
import { releaseKeyFingerprint, renderInstallScript, signSums } from "../src/release";
import { formatSha256Sums } from "../src/update";
import { RELEASE_PUBLIC_KEY_PLACEHOLDER } from "../src/version";

const TEMPLATE = join(import.meta.dir, "../install.sh");
const ARCH = process.arch === "arm64" ? "arm64" : "amd64";
const NAME = `anyone-host-linux-${ARCH}`;
const BINARY_TEXT = '#!/bin/sh\necho "anyone-host 0.1.0"\n';
const BINARY = new TextEncoder().encode(BINARY_TEXT);
/** A throwaway test key, never a release key. */
const SEED = new Uint8Array(32).fill(3);
const PUB = Buffer.from(ed25519.getPublicKey(SEED)).toString("hex");
/** The signing function sign-release.ts uses, so openssl here checks what a real release would carry. */
const sign = (text: string) => signSums(new TextEncoder().encode(text), SEED);
const GOOD_SUMS = formatSha256Sums([{ name: NAME, bytes: BINARY }]);

function openssl3(): boolean {
  if (!Bun.which("openssl")) return false;
  const p = Bun.spawnSync(["openssl", "version"]);
  return /^OpenSSL [3-9]\./.test(new TextDecoder().decode(p.stdout));
}
const HAS_OPENSSL3 = openssl3();

let dir = "";
let script = "";
let unsetScript = "";
/** PATH folder holding every tool of /usr/bin except openssl. */
let noOpensslBin = "";
/** PATH folder holding every tool of /usr/bin except curl, so the script falls back to wget. */
let noCurlBin = "";
/** PATH folder whose openssl claims to be 1.1.1. */
let oldOpensslBin = "";
let files: Record<string, string | Uint8Array> = {};
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "anyone-host-install-"));
  const template = await readFile(TEMPLATE, "utf8");
  script = join(dir, "install.sh");
  await Bun.write(script, renderInstallScript(template, "someone/anyone-tools", PUB));
  unsetScript = join(dir, "install-unset.sh");
  await Bun.write(unsetScript, renderInstallScript(template, "someone/anyone-tools", RELEASE_PUBLIC_KEY_PLACEHOLDER));

  noOpensslBin = join(dir, "no-openssl-bin");
  await mkdir(noOpensslBin);
  for (const name of await readdir("/usr/bin")) {
    if (name !== "openssl") await symlink(join("/usr/bin", name), join(noOpensslBin, name));
  }
  noCurlBin = join(dir, "no-curl-bin");
  await mkdir(noCurlBin);
  for (const name of await readdir("/usr/bin")) {
    if (name !== "curl") await symlink(join("/usr/bin", name), join(noCurlBin, name));
  }
  oldOpensslBin = join(dir, "old-openssl-bin");
  await mkdir(oldOpensslBin);
  await writeFile(join(oldOpensslBin, "openssl"), '#!/bin/sh\necho "OpenSSL 1.1.1w  11 Sep 2023"\n');
  await chmod(join(oldOpensslBin, "openssl"), 0o755);

  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const f = files[new URL(req.url).pathname.slice(1)];
      return f !== undefined ? new Response(typeof f === "string" ? f : new Blob([new Uint8Array(f)])) : new Response("not found", { status: 404 });
    },
  });
});
afterAll(async () => {
  server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

const PATH = process.env.PATH ?? "/usr/bin:/bin";

/** Runs the script asynchronously, so this process's server can answer it. */
async function install(installDir: string | null, opts: { args?: string[]; path?: string; script?: string } = {}) {
  const env: Record<string, string> = { PATH: opts.path ?? PATH, ANYONE_HOST_BASE_URL: `http://127.0.0.1:${server.port}` };
  if (installDir) env.ANYONE_HOST_INSTALL_DIR = installDir;
  const p = Bun.spawn(["sh", opts.script ?? script, ...(opts.args ?? [])], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
const installed = (target: string) => Bun.file(join(target, "anyone-host")).exists();
const signedRelease = (sums = GOOD_SUMS, sigOver = sums) => ({ [NAME]: BINARY_TEXT, SHA256SUMS: sums, "SHA256SUMS.sig": sign(sigOver) });

describe("install.sh with OpenSSL 3", () => {
  test.skipIf(!HAS_OPENSSL3)("checks the signature and the checksum, then installs the binary for this arch", async () => {
    files = signedRelease();
    const target = join(dir, "ok/bin");
    const r = await install(target);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("The release signature is valid.");
    // The same fingerprint sign-release.ts prints for the README, computed here by the shell.
    expect(r.out).toContain(`Release key fingerprint: ${releaseKeyFingerprint(PUB)}`);
    expect(r.out).toContain("Next step: sudo anyone-host setup");
    expect(sha256Hex(new Uint8Array(await readFile(join(target, "anyone-host"))))).toBe(sha256Hex(BINARY));
    expect((await stat(join(target, "anyone-host"))).mode & 0o777).toBe(0o755);
  });

  test.skipIf(!HAS_OPENSSL3)("a SHA256SUMS changed after signing installs nothing, even when its checksum matches the binary", async () => {
    const evilBinary = '#!/bin/sh\necho evil\n';
    const evilSums = formatSha256Sums([{ name: NAME, bytes: new TextEncoder().encode(evilBinary) }]);
    files = { [NAME]: evilBinary, SHA256SUMS: evilSums, "SHA256SUMS.sig": sign(GOOD_SUMS) };
    const target = join(dir, "tampered/bin");
    const r = await install(target);
    expect(r.code).toBe(1);
    expect(r.err).toContain("signature on SHA256SUMS is not valid");
    expect(await installed(target)).toBe(false);
  });

  test.skipIf(!HAS_OPENSSL3)("a signature by another key installs nothing", async () => {
    files = { ...signedRelease(), "SHA256SUMS.sig": ed25519.sign(new TextEncoder().encode(GOOD_SUMS), new Uint8Array(32).fill(4)) };
    const target = join(dir, "otherkey/bin");
    const r = await install(target);
    expect(r.code).toBe(1);
    expect(r.err).toContain("signature on SHA256SUMS is not valid");
    expect(await installed(target)).toBe(false);
  });

  test.skipIf(!HAS_OPENSSL3)("a checksum mismatch installs nothing", async () => {
    files = signedRelease(`${"0".repeat(64)}  ${NAME}\n`);
    const target = join(dir, "bad/bin");
    const r = await install(target);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Checksum mismatch");
    expect(await installed(target)).toBe(false);
  });

  test.skipIf(!HAS_OPENSSL3)("SHA256SUMS without this arch installs nothing", async () => {
    files = signedRelease(`${"0".repeat(64)}  something-else\n`);
    const target = join(dir, "none/bin");
    const r = await install(target);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`has no line for ${NAME}`);
    expect(await installed(target)).toBe(false);
  });

  test.skipIf(!HAS_OPENSSL3)("the manual check it prints works and accepts this release", async () => {
    files = signedRelease();
    const r = await install(join(dir, "manual/bin"), { path: `${noOpensslBin}` });
    const work = join(dir, "manual-check");
    await mkdir(work);
    await writeFile(join(work, "SHA256SUMS"), GOOD_SUMS);
    await writeFile(join(work, "SHA256SUMS.sig"), sign(GOOD_SUMS));
    const commands = r.err
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("printf ") || l.startsWith("openssl pkeyutl"));
    expect(commands.length).toBe(2);
    const p = Bun.spawn(["sh", "-c", commands.join("\n")], { cwd: work, stdout: "pipe", stderr: "pipe" });
    expect(await new Response(p.stdout).text()).toContain("Signature Verified Successfully");
    expect(await p.exited).toBe(0);
  });
});

describe("install.sh without a usable openssl", () => {
  for (const [label, path] of [
    ["no openssl", () => noOpensslBin],
    ["OpenSSL 1.1.1", () => `${oldOpensslBin}:${PATH}`],
  ] as const) {
    test(`${label}: refuses, and prints the manual check and the key`, async () => {
      files = signedRelease();
      const target = join(dir, `${label.replace(/\W/g, "")}/bin`);
      const r = await install(target, { path: path() });
      expect(r.code).toBe(1);
      expect(r.err).toContain("OpenSSL 3");
      expect(r.err).toContain("openssl pkeyutl -verify -rawin -pubin");
      expect(r.err).toContain(PUB);
      expect(r.err).toContain("--skip-signature-check");
      expect(r.err).toContain("Nothing was installed.");
      expect(await installed(target)).toBe(false);
    });
  }

  test("--skip-signature-check installs on the checksum alone, with a warning", async () => {
    files = { [NAME]: BINARY_TEXT, SHA256SUMS: GOOD_SUMS };
    const target = join(dir, "skip/bin");
    const r = await install(target, { path: noOpensslBin, args: ["--skip-signature-check"] });
    expect(r.code).toBe(0);
    expect(r.err).toContain("WARNING: the release signature was not checked");
    expect(sha256Hex(new Uint8Array(await readFile(join(target, "anyone-host"))))).toBe(sha256Hex(BINARY));
  });

  test("--skip-signature-check still refuses a checksum mismatch", async () => {
    files = { [NAME]: BINARY_TEXT, SHA256SUMS: `${"0".repeat(64)}  ${NAME}\n` };
    const target = join(dir, "skipbad/bin");
    const r = await install(target, { path: noOpensslBin, args: ["--skip-signature-check"] });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Checksum mismatch");
    expect(await installed(target)).toBe(false);
  });
});

describe("install.sh, other cases", () => {
  test("a build without a release key refuses, and does not suggest --skip-signature-check", async () => {
    files = signedRelease();
    const target = join(dir, "unset/bin");
    const r = await install(target, { script: unsetScript });
    expect(r.code).toBe(1);
    expect(r.err).toContain("built without a release signing key");
    expect(r.err).toContain("Download install.sh from the official release page.");
    expect(r.err).not.toContain("--skip-signature-check");
    expect(await installed(target)).toBe(false);
  });

  test("a build without a release key refuses --skip-signature-check too", async () => {
    files = { [NAME]: BINARY_TEXT, SHA256SUMS: GOOD_SUMS };
    const target = join(dir, "unsetskip/bin");
    const r = await install(target, { script: unsetScript, args: ["--skip-signature-check"] });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(
      "This copy of install.sh has no release key, so it cannot be trusted at all. Download install.sh from the official release page.",
    );
    expect(r.out).not.toContain("Downloading");
    expect(await installed(target)).toBe(false);
  });

  test.skipIf(!Bun.which("wget"))("without curl it falls back to wget --https-only and still checks the download (final review M4)", async () => {
    expect(await readFile(script, "utf8")).toContain('wget --https-only -q -O "$2" "$1"');
    // GNU wget applies --https-only to recursive downloads only, so this http:// test server still
    // works; what protects the wget path is the checksum (and the signature, with OpenSSL 3).
    files = { [NAME]: BINARY_TEXT, SHA256SUMS: GOOD_SUMS };
    const ok = join(dir, "wget/bin");
    const r = await install(ok, { path: noCurlBin, args: ["--skip-signature-check"] });
    expect(r.code).toBe(0);
    expect(await installed(ok)).toBe(true);
    files = { [NAME]: BINARY_TEXT, SHA256SUMS: `${"0".repeat(64)}  ${NAME}\n` };
    const bad = join(dir, "wgetbad/bin");
    const r2 = await install(bad, { path: noCurlBin, args: ["--skip-signature-check"] });
    expect(r2.err).toContain("Checksum mismatch");
    expect(await installed(bad)).toBe(false);
  });

  test("a missing signature file installs nothing", async () => {
    files = { [NAME]: BINARY_TEXT, SHA256SUMS: GOOD_SUMS };
    const target = join(dir, "nosig/bin");
    const r = await install(target);
    expect(r.code).not.toBe(0);
    expect(await installed(target)).toBe(false);
  });

  test("a missing download fails cleanly", async () => {
    files = {};
    const target = join(dir, "missing/bin");
    const r = await install(target);
    expect(r.code).not.toBe(0);
    expect(await installed(target)).toBe(false);
  });

  test("an unknown option is refused before any download", async () => {
    files = signedRelease();
    const r = await install(join(dir, "opt/bin"), { args: ["--yes"] });
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown option: --yes");
  });

  test.skipIf(process.getuid?.() === 0)("installing to /usr/local/bin needs root", async () => {
    const r = await install(null);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Run this as root");
  });

  test("the rendered script holds the repo and key, and no token is left", async () => {
    const text = await readFile(script, "utf8");
    expect(text).toContain('REPO="someone/anyone-tools"');
    expect(text).toContain(`RELEASE_KEY_HEX="${PUB}"`);
    expect(text).not.toMatch(/__[A-Z_]+__/);
  });

  test.skipIf(!Bun.which("openssl"))("the fingerprint check in install.md gives the same fingerprint as sign-release.ts", async () => {
    const guide = await readFile(join(import.meta.dir, "../../../docs/host/install.md"), "utf8");
    const command = guide.split("\n").map((l) => l.trim()).find((l) => l.startsWith("sed -n 's/^RELEASE_KEY_SPKI="));
    expect(command).toBeDefined();
    const p = Bun.spawn(["sh", "-c", command!], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    expect((await new Response(p.stdout).text()).split(" ")[0]).toBe(releaseKeyFingerprint(PUB));
    expect(await p.exited).toBe(0);
  });

  test.skipIf(!Bun.which("shellcheck"))("shellcheck finds nothing", async () => {
    const p = Bun.spawn(["shellcheck", "-s", "sh", script], { stdout: "pipe", stderr: "pipe" });
    expect(await new Response(p.stdout).text()).toBe("");
    expect(await p.exited).toBe(0);
  });
});
