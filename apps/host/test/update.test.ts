import { describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519";
import { sha256Hex } from "../src/hash";
import { NetError } from "../src/net";
import { PATHS } from "../src/paths";
import type { FileWriter } from "../src/sys";
import {
  assetName,
  DOWNLOAD_BINARY_TIMEOUT_MS,
  formatSha256Sums,
  isNewer,
  MAX_BINARY_BYTES,
  parseRelease,
  parseSha256Sums,
  runUpdate,
  STALE_TEMP_MS,
  UpdateError,
} from "../src/update";
import { RELEASE_PUBLIC_KEY, RELEASE_PUBLIC_KEY_PLACEHOLDER, REPO, REPO_PLACEHOLDER } from "../src/version";
import { fakeNet } from "./helpers/fake-net";
import { FakeSys } from "./helpers/fake-sys";

const R = "someone/anyone-tools";
const DL = `https://github.com/${R}/releases/download/v0.2.0`;
const enc = new TextEncoder();
const NEW_BIN = enc.encode("new binary bytes");
const SEED = new Uint8Array(32).fill(9);
const KEY = Buffer.from(ed25519.getPublicKey(SEED)).toString("hex");
const OTHER_KEY = Buffer.from(ed25519.getPublicKey(new Uint8Array(32).fill(10))).toString("hex");
const sign = (text: string) => ed25519.sign(enc.encode(text), SEED);

describe("SHA256SUMS", () => {
  const h1 = "a".repeat(64);
  const h2 = "b".repeat(64);
  test("parses sha256sum output, text or binary mode", () => {
    const m = parseSha256Sums(`${h1}  anyone-host-linux-amd64\n${h2} *anyone-host-linux-arm64\n\n`);
    expect([...m]).toEqual([
      ["anyone-host-linux-amd64", h1],
      ["anyone-host-linux-arm64", h2],
    ]);
  });
  test("refuses malformed lines and duplicate names", () => {
    expect(() => parseSha256Sums("xyz  file\n")).toThrow(UpdateError);
    expect(() => parseSha256Sums(`${h1}  a\n${h2}  a\n`)).toThrow(/twice/);
  });
  test("format and parse round-trip, sorted by name", () => {
    const text = formatSha256Sums([
      { name: "b", bytes: enc.encode("2") },
      { name: "a", bytes: enc.encode("1") },
    ]);
    expect(text).toBe(`${sha256Hex(enc.encode("1"))}  a\n${sha256Hex(enc.encode("2"))}  b\n`);
    expect(parseSha256Sums(text).get("b")).toBe(sha256Hex(enc.encode("2")));
  });
});

describe("versions and releases", () => {
  test("isNewer compares semver tags", () => {
    expect(isNewer("v0.2.0", "0.1.0")).toBe(true);
    expect(isNewer("v0.1.10", "0.1.9")).toBe(true);
    expect(isNewer("v0.1.0", "0.1.0")).toBe(false);
    expect(isNewer("v0.0.9", "0.1.0")).toBe(false);
    expect(isNewer("nightly", "0.1.0")).toBe(false);
  });
  test("asset names per architecture", () => {
    expect(assetName("amd64")).toBe("anyone-host-linux-amd64");
    expect(assetName("arm64")).toBe("anyone-host-linux-arm64");
  });
  const rel = (urls: Record<string, string>, tag = "v0.2.0") =>
    parseRelease({ tag_name: tag, assets: Object.entries(urls).map(([name, browser_download_url]) => ({ name, browser_download_url })) }, R);
  test("parseRelease keeps only assets served from this repo's downloads for this tag", () => {
    const r = rel({ SHA256SUMS: `${DL}/SHA256SUMS`, "anyone-host-linux-amd64": "https://evil.example/x" });
    expect(r.tag).toBe("v0.2.0");
    expect([...r.assets.keys()]).toEqual(["SHA256SUMS"]);
    expect(() => parseRelease({ assets: [] }, R)).toThrow(UpdateError);
  });
  test("refuses a .. path, an encoded dot, another tag, another origin and plain http", () => {
    const r = rel({
      a: `${DL}/../../../other/repo/releases/download/v0.2.0/a`,
      b: `${DL}/%2E%2E/b`,
      c: `https://github.com/${R}/releases/download/v0.1.0/c`,
      d: `https://github.com.evil.example/${R}/releases/download/v0.2.0/d`,
      e: `http://github.com/${R}/releases/download/v0.2.0/e`,
      f: `https://github.com:8443/${R}/releases/download/v0.2.0/f`,
      g: `https://user@github.com/${R}/releases/download/v0.2.0/g`,
      h: "not a url",
    });
    expect([...r.assets.keys()]).toEqual([]);
  });
  test("the repo and tag in the path match without regard to case", () => {
    const r = rel({ SHA256SUMS: "https://github.com/SomeOne/Anyone-Tools/releases/download/V0.2.0/SHA256SUMS" });
    expect([...r.assets.keys()]).toEqual(["SHA256SUMS"]);
  });
  test("REPO and RELEASE_PUBLIC_KEY are placeholders until release time", () => {
    expect(REPO).toBe(REPO_PLACEHOLDER);
    expect(RELEASE_PUBLIC_KEY).toBe(RELEASE_PUBLIC_KEY_PLACEHOLDER);
  });
});

interface NetOpts {
  sums?: string;
  sig?: Uint8Array | null;
  bin?: Uint8Array;
  tag?: string;
  binError?: boolean;
  download?: (url: string, sink: (chunk: Uint8Array) => Promise<void>) => Promise<{ status: number; bytes: number }>;
}

function releaseNet(opts: NetOpts = {}) {
  const bin = opts.bin ?? NEW_BIN;
  const sums = opts.sums ?? `${sha256Hex(NEW_BIN)}  anyone-host-linux-amd64\n`;
  const sig = opts.sig === undefined ? sign(sums) : opts.sig;
  const assets = [
    { name: "anyone-host-linux-amd64", browser_download_url: `${DL}/anyone-host-linux-amd64` },
    { name: "SHA256SUMS", browser_download_url: `${DL}/SHA256SUMS` },
  ];
  if (sig !== null) assets.push({ name: "SHA256SUMS.sig", browser_download_url: `${DL}/SHA256SUMS.sig` });
  const json = JSON.stringify({ tag_name: opts.tag ?? "v0.2.0", assets });
  return fakeNet({
    get: (url) => {
      if (url === `https://api.github.com/repos/${R}/releases/latest`) return { status: 200, body: enc.encode(json) };
      if (url === `${DL}/SHA256SUMS`) return { status: 200, body: enc.encode(sums) };
      if (url === `${DL}/SHA256SUMS.sig` && sig) return { status: 200, body: sig };
      if (url === `${DL}/anyone-host-linux-amd64`) {
        if (opts.binError) throw new NetError("timed out after 900000 ms: objects.githubusercontent.com");
        return { status: 200, body: bin };
      }
      return { status: 404, body: new Uint8Array() };
    },
    download: opts.download,
  });
}

const TMP = /^\/usr\/local\/bin\/\.anyone-host\.\d+\.[0-9a-f-]{36}\.new$/;

function updateSys(versionOut = "anyone-host 0.2.0\n") {
  return new FakeSys()
    .seedFile(PATHS.binary, "old binary", 0o755)
    .onExec((cmd, args) => (cmd.startsWith("/usr/local/bin/.anyone-host.") && args[0] === "--version" ? { code: 0, stdout: versionOut, stderr: "" } : undefined));
}

const base = { arch: "amd64" as const, repo: R, publicKey: KEY, current: "0.1.0" };
const yes = async () => true;
const quiet = () => {};

describe("runUpdate: guards", () => {
  test("refuses to run while REPO is the placeholder", async () => {
    await expect(runUpdate({ sys: updateSys(), net: releaseNet(), confirm: yes, out: quiet, ...base, repo: REPO_PLACEHOLDER })).rejects.toThrow(
      /release repository/,
    );
  });

  test("refuses to run while RELEASE_PUBLIC_KEY is the placeholder, or not 64 hex digits", async () => {
    const net = releaseNet();
    await expect(runUpdate({ sys: updateSys(), net, confirm: yes, out: quiet, ...base, publicKey: RELEASE_PUBLIC_KEY_PLACEHOLDER })).rejects.toThrow(
      /release signing key/,
    );
    await expect(runUpdate({ sys: updateSys(), net, confirm: yes, out: quiet, ...base, publicKey: "ab" })).rejects.toThrow(/release signing key/);
    expect(net.gets).toEqual([]);
  });

  test("already up to date", async () => {
    const out: string[] = [];
    const r = await runUpdate({ sys: updateSys(), net: releaseNet({ tag: "v0.1.0" }), confirm: yes, out: (l) => out.push(l), ...base });
    expect(r).toBe("current");
    expect(out.join("\n")).toContain("latest version");
  });

  test("versions that cannot be compared are an error, not 'latest' (M9)", async () => {
    await expect(runUpdate({ sys: updateSys(), net: releaseNet({ tag: "nightly" }), confirm: yes, out: quiet, ...base })).rejects.toThrow(
      "cannot compare versions (nightly vs 0.1.0)",
    );
    await expect(runUpdate({ sys: updateSys(), net: releaseNet(), confirm: yes, out: quiet, ...base, current: "dev" })).rejects.toThrow(
      "cannot compare versions (v0.2.0 vs dev)",
    );
  });
});

describe("runUpdate: the happy path", () => {
  test("verifies the signature and the hash, asks, test-runs the new binary, then renames it over the old one", async () => {
    const sys = updateSys();
    const asked: string[] = [];
    const net = releaseNet();
    const r = await runUpdate({ sys, net, confirm: async (q) => (asked.push(q), true), out: quiet, ...base });
    expect(r).toBe("updated");
    expect(asked).toEqual([`Replace ${PATHS.binary} (0.1.0) with v0.2.0?`]);
    expect(sys.text(PATHS.binary)).toBe("new binary bytes");
    expect((await sys.stat(PATHS.binary))?.mode).toBe(0o755);
    expect(sys.commands()[0]).toMatch(/^\/usr\/local\/bin\/\.anyone-host\.\d+\.[0-9a-f-]+\.new --version$/);
    expect(sys.calls[0]!.opts?.timeoutMs).toBe(30_000);
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
    expect(net.downloads).toEqual([{ url: `${DL}/anyone-host-linux-amd64`, maxBytes: 200 * 1024 * 1024, timeoutMs: 15 * 60_000 }]);
    expect([MAX_BINARY_BYTES, DOWNLOAD_BINARY_TIMEOUT_MS]).toEqual([200 * 1024 * 1024, 15 * 60_000]);
  });

  test("the binary is streamed into a new temp file (createFile, 0755), and the folder is fsynced after the rename", async () => {
    const sys = updateSys();
    const events: string[] = [];
    const createFile = sys.createFile.bind(sys);
    sys.createFile = async (path, mode): Promise<FileWriter> => {
      events.push(`create:${TMP.test(path) ? "tmp" : path}:${mode.toString(8)}`);
      const w = await createFile(path, mode);
      return {
        write: (c) => (events.push("write"), w.write(c)),
        close: () => (events.push("close"), w.close()),
        abort: () => (events.push("abort"), w.abort()),
      };
    };
    const rename = sys.rename.bind(sys);
    sys.rename = async (a, b) => (events.push(`rename:${b}`), rename(a, b));
    const fsyncDir = sys.fsyncDir.bind(sys);
    sys.fsyncDir = async (d) => (events.push(`fsync:${d}`), fsyncDir(d));
    await runUpdate({ sys, net: releaseNet(), confirm: yes, out: quiet, ...base });
    expect(events).toEqual(["create:tmp:755", "write", "close", `rename:${PATHS.binary}`, "fsync:/usr/local/bin"]);
  });
});

describe("runUpdate: aborts", () => {
  test("a checksum mismatch aborts before asking, removes the temp file, keeps the current binary", async () => {
    const sys = updateSys();
    let asked = false;
    await expect(
      runUpdate({ sys, net: releaseNet({ bin: enc.encode("tampered") }), confirm: async () => ((asked = true), true), out: quiet, ...base }),
    ).rejects.toThrow(/checksum mismatch/);
    expect(asked).toBe(false);
    expect(sys.text(PATHS.binary)).toBe("old binary");
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
  });

  test("a download over the cap is aborted and the temp file removed", async () => {
    const sys = updateSys();
    const net = releaseNet({
      download: async (_url, sink) => {
        await sink(new Uint8Array(1000));
        throw new NetError(`response too large: over ${MAX_BINARY_BYTES} bytes`);
      },
    });
    await expect(runUpdate({ sys, net, confirm: yes, out: quiet, ...base })).rejects.toThrow(/too large/);
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
    expect(sys.text(PATHS.binary)).toBe("old binary");
  });

  test("SHA256SUMS without this architecture aborts", async () => {
    await expect(runUpdate({ sys: updateSys(), net: releaseNet({ sums: `${"c".repeat(64)}  other\n` }), confirm: yes, out: quiet, ...base })).rejects.toThrow(
      /no checksum/,
    );
  });

  test("saying no changes nothing", async () => {
    const sys = updateSys();
    expect(await runUpdate({ sys, net: releaseNet(), confirm: async () => false, out: quiet, ...base })).toBe("cancelled");
    expect(sys.text(PATHS.binary)).toBe("old binary");
    expect(sys.calls).toEqual([]);
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
  });

  test("a new binary that reports the wrong version is removed and the old one kept", async () => {
    const sys = updateSys("anyone-host 0.1.5\n");
    await expect(runUpdate({ sys, net: releaseNet(), confirm: yes, out: quiet, ...base })).rejects.toThrow(/reports/);
    expect(sys.text(PATHS.binary)).toBe("old binary");
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
  });

  test("a --version that times out is a failure: the temp file is removed and the old binary kept", async () => {
    const sys = new FakeSys()
      .seedFile(PATHS.binary, "old binary", 0o755)
      .onExec(() => ({ code: 124, stdout: "anyone-host 0.2.0\n", stderr: "", timedOut: true }));
    await expect(runUpdate({ sys, net: releaseNet(), confirm: yes, out: quiet, ...base })).rejects.toThrow(/timed out/);
    expect(sys.text(PATHS.binary)).toBe("old binary");
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
  });

  test("a failed download is a NetError and changes nothing", async () => {
    const sys = updateSys();
    await expect(runUpdate({ sys, net: releaseNet({ binError: true }), confirm: yes, out: quiet, ...base })).rejects.toThrow(NetError);
    expect(sys.text(PATHS.binary)).toBe("old binary");
    expect(sys.calls).toEqual([]);
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
  });

  test("an unreadable release answer is an UpdateError", async () => {
    const net = fakeNet({ get: () => ({ status: 200, body: enc.encode("<html>") }) });
    await expect(runUpdate({ sys: updateSys(), net, confirm: yes, out: quiet, ...base })).rejects.toThrow(/could not read the latest release/);
  });

  test("the reported version is sanitised in the error", async () => {
    const sys = updateSys("evil\x1b[2J\n");
    const err = await runUpdate({ sys, net: releaseNet(), confirm: yes, out: quiet, ...base }).catch((e) => e);
    expect(err).toBeInstanceOf(UpdateError);
    expect(err.message).toContain("evil\\x1b[2J");
    expect(err.message).not.toContain("\x1b");
  });
});

describe("runUpdate: the SHA256SUMS signature", () => {
  test("tampered SHA256SUMS: refused before any hash is trusted or the binary downloaded", async () => {
    const good = `${sha256Hex(NEW_BIN)}  anyone-host-linux-amd64\n`;
    const evil = `${sha256Hex(enc.encode("evil"))}  anyone-host-linux-amd64\n`;
    const net = releaseNet({ sums: evil, sig: sign(good), bin: enc.encode("evil") });
    const sys = updateSys();
    await expect(runUpdate({ sys, net, confirm: yes, out: quiet, ...base })).rejects.toThrow(/signature/);
    expect(net.downloads).toEqual([]);
    expect(sys.text(PATHS.binary)).toBe("old binary");
  });

  test("a signature by another key is refused", async () => {
    const net = releaseNet();
    await expect(runUpdate({ sys: updateSys(), net, confirm: yes, out: quiet, ...base, publicKey: OTHER_KEY })).rejects.toThrow(/signature/);
    expect(net.downloads).toEqual([]);
  });

  test("a release without SHA256SUMS.sig is refused", async () => {
    const net = releaseNet({ sig: null });
    await expect(runUpdate({ sys: updateSys(), net, confirm: yes, out: quiet, ...base })).rejects.toThrow(/SHA256SUMS\.sig/);
    expect(net.downloads).toEqual([]);
  });

  test("a .sig that is not exactly 64 raw bytes is refused", async () => {
    const sums = `${sha256Hex(NEW_BIN)}  anyone-host-linux-amd64\n`;
    const b64 = enc.encode(Buffer.from(sign(sums)).toString("base64"));
    await expect(runUpdate({ sys: updateSys(), net: releaseNet({ sig: b64 }), confirm: yes, out: quiet, ...base })).rejects.toThrow(/64 bytes/);
  });
});

describe("runUpdate: stale temp files (M10)", () => {
  test(`temp files older than ${STALE_TEMP_MS / 60_000} minutes are removed first; newer ones and other files are kept`, async () => {
    const sys = updateSys();
    const now = sys.now();
    const uuid = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const old = `/usr/local/bin/.anyone-host.${now - STALE_TEMP_MS - 1}.${uuid}.new`;
    const fresh = `/usr/local/bin/.anyone-host.${now - 50 * 60_000}.${uuid}.new`;
    sys.seedFile(old, "x", 0o755).seedFile(fresh, "y", 0o755).seedFile("/usr/local/bin/other-tool", "z", 0o755);
    expect(await runUpdate({ sys, net: releaseNet({ tag: "v0.1.0" }), confirm: yes, out: quiet, ...base })).toBe("current");
    expect(await sys.exists(old)).toBe(false);
    expect(await sys.exists(fresh)).toBe(true);
    expect(await sys.exists("/usr/local/bin/other-tool")).toBe(true);
  });

  test("an hour, longer than the 15 min download plus the confirm prompt", () => {
    expect(STALE_TEMP_MS).toBe(60 * 60_000);
    expect(STALE_TEMP_MS).toBeGreaterThan(DOWNLOAD_BINARY_TIMEOUT_MS);
  });

  test("a temp file dated more than an hour in the future (a clock that stepped back) is removed too", async () => {
    const sys = updateSys();
    const now = sys.now();
    const uuid = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const future = `/usr/local/bin/.anyone-host.${now + STALE_TEMP_MS + 1}.${uuid}.new`;
    const nearFuture = `/usr/local/bin/.anyone-host.${now + 60_000}.${uuid}.new`;
    sys.seedFile(future, "x", 0o755).seedFile(nearFuture, "y", 0o755);
    await runUpdate({ sys, net: releaseNet({ tag: "v0.1.0" }), confirm: yes, out: quiet, ...base });
    expect(await sys.exists(future)).toBe(false);
    expect(await sys.exists(nearFuture)).toBe(true);
  });
});
