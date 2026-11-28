import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/hash";
import { NetError } from "../src/net";
import { PATHS } from "../src/paths";
import { TIMEOUTS } from "../src/system/timeouts";
import {
  assetName,
  formatSha256Sums,
  isNewer,
  parseRelease,
  parseSha256Sums,
  runUpdate,
  UpdateError,
} from "../src/update";
import { REPO, REPO_PLACEHOLDER } from "../src/version";
import { fakeNet } from "./helpers/fake-net";
import { FakeSys } from "./helpers/fake-sys";

const R = "someone/anyone-tools";
const DL = `https://github.com/${R}/releases/download/v0.2.0`;
const enc = new TextEncoder();
const NEW_BIN = enc.encode("new binary bytes");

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
  test("parseRelease keeps only assets served from this repo's release downloads", () => {
    const rel = parseRelease(
      {
        tag_name: "v0.2.0",
        assets: [
          { name: "SHA256SUMS", browser_download_url: `${DL}/SHA256SUMS` },
          { name: "anyone-host-linux-amd64", browser_download_url: "https://evil.example/x" },
        ],
      },
      R,
    );
    expect(rel.tag).toBe("v0.2.0");
    expect([...rel.assets.keys()]).toEqual(["SHA256SUMS"]);
    expect(() => parseRelease({ assets: [] }, R)).toThrow(UpdateError);
  });
  test("REPO is the placeholder until release time", () => {
    expect(REPO).toBe(REPO_PLACEHOLDER);
  });
});

function releaseNet(opts: { sums?: string; bin?: Uint8Array; tag?: string; binError?: boolean } = {}) {
  const bin = opts.bin ?? NEW_BIN;
  const sums = opts.sums ?? `${sha256Hex(NEW_BIN)}  anyone-host-linux-amd64\n`;
  const json = JSON.stringify({
    tag_name: opts.tag ?? "v0.2.0",
    assets: [
      { name: "anyone-host-linux-amd64", browser_download_url: `${DL}/anyone-host-linux-amd64` },
      { name: "SHA256SUMS", browser_download_url: `${DL}/SHA256SUMS` },
    ],
  });
  return fakeNet({
    get: (url) => {
      if (url === `https://api.github.com/repos/${R}/releases/latest`) return { status: 200, body: enc.encode(json) };
      if (url === `${DL}/SHA256SUMS`) return { status: 200, body: enc.encode(sums) };
      if (url === `${DL}/anyone-host-linux-amd64`) {
        if (opts.binError) throw new NetError("timed out after 300000 ms: objects.githubusercontent.com");
        return { status: 200, body: bin };
      }
      return { status: 404, body: new Uint8Array() };
    },
  });
}

function updateSys(versionOut = "anyone-host 0.2.0\n") {
  return new FakeSys()
    .seedFile(PATHS.binary, "old binary", 0o755)
    .onExec((cmd, args) => (cmd.startsWith("/usr/local/bin/.anyone-host.") && args[0] === "--version" ? { code: 0, stdout: versionOut, stderr: "" } : undefined));
}

const base = { arch: "amd64" as const, repo: R, current: "0.1.0" };

describe("runUpdate", () => {
  test("refuses to run while REPO is the placeholder", async () => {
    const out: string[] = [];
    await expect(
      runUpdate({ sys: updateSys(), net: releaseNet(), confirm: async () => true, out: (l) => out.push(l), ...base, repo: REPO_PLACEHOLDER }),
    ).rejects.toThrow(/release repository/);
  });

  test("already up to date", async () => {
    const out: string[] = [];
    const r = await runUpdate({ sys: updateSys(), net: releaseNet({ tag: "v0.1.0" }), confirm: async () => true, out: (l) => out.push(l), ...base });
    expect(r).toBe("current");
    expect(out.join("\n")).toContain("latest version");
  });

  test("verifies, asks, test-runs the new binary, then renames it over the old one", async () => {
    const sys = updateSys();
    const asked: string[] = [];
    const r = await runUpdate({ sys, net: releaseNet(), confirm: async (q) => (asked.push(q), true), out: () => {}, ...base });
    expect(r).toBe("updated");
    expect(asked).toEqual([`Replace ${PATHS.binary} (0.1.0) with v0.2.0?`]);
    expect(sys.text(PATHS.binary)).toBe("new binary bytes");
    expect((await sys.stat(PATHS.binary))?.mode).toBe(0o755);
    expect(sys.commands()[0]).toMatch(/^\/usr\/local\/bin\/\.anyone-host\.[0-9a-f-]+\.new --version$/);
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
  });

  test("a checksum mismatch aborts before asking and keeps the current binary", async () => {
    const sys = updateSys();
    let asked = false;
    await expect(
      runUpdate({ sys, net: releaseNet({ bin: enc.encode("tampered") }), confirm: async () => ((asked = true), true), out: () => {}, ...base }),
    ).rejects.toThrow(/checksum mismatch/);
    expect(asked).toBe(false);
    expect(sys.text(PATHS.binary)).toBe("old binary");
  });

  test("SHA256SUMS without this architecture aborts", async () => {
    await expect(
      runUpdate({ sys: updateSys(), net: releaseNet({ sums: `${"c".repeat(64)}  other\n` }), confirm: async () => true, out: () => {}, ...base }),
    ).rejects.toThrow(/no checksum/);
  });

  test("saying no changes nothing", async () => {
    const sys = updateSys();
    expect(await runUpdate({ sys, net: releaseNet(), confirm: async () => false, out: () => {}, ...base })).toBe("cancelled");
    expect(sys.text(PATHS.binary)).toBe("old binary");
    expect(sys.calls).toEqual([]);
  });

  test("a new binary that reports the wrong version is removed and the old one kept", async () => {
    const sys = updateSys("anyone-host 0.1.5\n");
    await expect(runUpdate({ sys, net: releaseNet(), confirm: async () => true, out: () => {}, ...base })).rejects.toThrow(/reports/);
    expect(sys.text(PATHS.binary)).toBe("old binary");
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
  });

  test("the temp file is exclusive, --version has a 30 s deadline, and the folder is fsynced after the rename", async () => {
    const sys = updateSys();
    const writes: { path: string; mode: number; exclusive?: boolean }[] = [];
    const writeFile = sys.writeFile.bind(sys);
    sys.writeFile = async (path, data, mode, opts) => {
      writes.push({ path, mode, exclusive: opts?.exclusive });
      return writeFile(path, data, mode, opts);
    };
    await runUpdate({ sys, net: releaseNet(), confirm: async () => true, out: () => {}, ...base });
    expect(writes.length).toBe(1);
    expect(writes[0]!.path).toMatch(/^\/usr\/local\/bin\/\.anyone-host\.[0-9a-f-]+\.new$/);
    expect(writes[0]).toMatchObject({ mode: 0o755, exclusive: true });
    expect(TIMEOUTS.newBinaryVersion).toBe(30_000);
    expect(sys.calls[0]!.opts?.timeoutMs).toBe(30_000);
    expect(sys.syncedDirs.at(-1)).toBe("/usr/local/bin");
  });

  test("a --version that times out is a failure: the temp file is removed and the old binary kept", async () => {
    const sys = new FakeSys()
      .seedFile(PATHS.binary, "old binary", 0o755)
      .onExec(() => ({ code: 124, stdout: "anyone-host 0.2.0\n", stderr: "", timedOut: true }));
    await expect(runUpdate({ sys, net: releaseNet(), confirm: async () => true, out: () => {}, ...base })).rejects.toThrow(/timed out/);
    expect(sys.text(PATHS.binary)).toBe("old binary");
    expect(await sys.readdir("/usr/local/bin")).toEqual(["anyone-host"]);
  });

  test("a failed download is a NetError and changes nothing", async () => {
    const sys = updateSys();
    await expect(runUpdate({ sys, net: releaseNet({ binError: true }), confirm: async () => true, out: () => {}, ...base })).rejects.toThrow(NetError);
    expect(sys.text(PATHS.binary)).toBe("old binary");
    expect(sys.calls).toEqual([]);
  });

  test("an unreadable release answer is an UpdateError", async () => {
    const net = fakeNet({ get: () => ({ status: 200, body: enc.encode("<html>") }) });
    await expect(runUpdate({ sys: updateSys(), net, confirm: async () => true, out: () => {}, ...base })).rejects.toThrow(
      /could not read the latest release/,
    );
  });

  test("the reported version is sanitised in the error", async () => {
    const sys = updateSys("evil\x1b[2J\n");
    const err = await runUpdate({ sys, net: releaseNet(), confirm: async () => true, out: () => {}, ...base }).catch((e) => e);
    expect(err).toBeInstanceOf(UpdateError);
    expect(err.message).toContain("evil\\x1b[2J");
    expect(err.message).not.toContain("\x1b");
  });
});
