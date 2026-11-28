import { describe, expect, test } from "bun:test";
import { PATHS } from "../src/paths";
import {
  checkAnonVersion,
  compareVersions,
  detect,
  DetectError,
  detectPlatform,
  parseAnonVersion,
  parseOsRelease,
  SUPPORTED_CODENAMES,
} from "../src/system/detect";
import { FakeSys } from "./helpers/fake-sys";

const NOBLE = `PRETTY_NAME="Ubuntu 24.04.1 LTS"
NAME="Ubuntu"
VERSION_ID="24.04"
VERSION_CODENAME=noble
ID=ubuntu
ID_LIKE=debian
`;
const BOOKWORM = `PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
VERSION_CODENAME=bookworm
ID=debian
`;
const TRIXIE = `PRETTY_NAME="Debian GNU/Linux 13 (trixie)"
VERSION_CODENAME=trixie
ID=debian
`;
const FEDORA = `PRETTY_NAME="Fedora Linux 41"
ID=fedora
VERSION_ID=41
`;

describe("parseOsRelease", () => {
  test("reads KEY=value, strips quotes, skips comments and blanks", () => {
    expect(parseOsRelease(`# c\n\nID="ubuntu"\nX='y z'\nBAD LINE\n`)).toEqual({ ID: "ubuntu", X: "y z" });
  });
});

describe("detectPlatform", () => {
  test("Ubuntu noble on x64 as root", () => {
    expect(detectPlatform(NOBLE, "x64", 0)).toEqual({ distro: "ubuntu", codename: "noble", arch: "amd64", pretty: "Ubuntu 24.04.1 LTS" });
  });
  test("Debian bookworm on arm64", () => {
    expect(detectPlatform(BOOKWORM, "arm64", 0).arch).toBe("arm64");
  });
  test("not root", () => {
    expect(() => detectPlatform(NOBLE, "x64", 1000)).toThrow(/needs root/);
  });
  test("not Debian or Ubuntu", () => {
    expect(() => detectPlatform(FEDORA, "x64", 0)).toThrow(/Debian and Ubuntu only/);
  });
  test("a codename Anyone has no 0.4.10.2 packages for", () => {
    expect(() => detectPlatform(TRIXIE, "x64", 0)).toThrow(/trixie/);
  });
  test("an unsupported architecture", () => {
    expect(() => detectPlatform(NOBLE, "arm", 0)).toThrow(/amd64 and arm64 only/);
  });
  test("the supported list is exactly the dists that carry anon 0.4.10.2", () => {
    expect([...SUPPORTED_CODENAMES]).toEqual(["bullseye", "bookworm", "focal", "jammy", "noble"]);
  });
});

describe("detect", () => {
  test("reads /etc/os-release through Sys", async () => {
    const sys = new FakeSys().seedFile(PATHS.osRelease, NOBLE);
    expect((await detect(sys, { arch: "x64", uid: 0 })).codename).toBe("noble");
  });
  test("a missing /etc/os-release is a DetectError", async () => {
    await expect(detect(new FakeSys(), { arch: "x64", uid: 0 })).rejects.toThrow(DetectError);
  });
});

describe("anon version", () => {
  test("parses the real output format", () => {
    expect(parseAnonVersion("Anon version 0.4.10.2-live.\n")).toEqual([0, 4, 10, 2]);
    expect(parseAnonVersion("Tor version 0.4.8.1.")).toBeNull();
  });
  test("compareVersions orders numerically", () => {
    expect(compareVersions([0, 4, 10, 2], [0, 4, 9, 11])).toBeGreaterThan(0);
    expect(compareVersions([0, 4, 10, 2], [0, 4, 10, 2])).toBe(0);
    expect(compareVersions([0, 4, 10, 1], [0, 4, 10, 2])).toBeLessThan(0);
  });

  const withVersion = (out: string, code = 0) =>
    new FakeSys().onExec((cmd, args) => (cmd === PATHS.anonBin && args[0] === "--version" ? { code, stdout: out, stderr: "" } : undefined));

  test("accepts 0.4.10.2 and newer", async () => {
    expect(await checkAnonVersion(withVersion("Anon version 0.4.10.2-live.\n"))).toBe("0.4.10.2");
    expect(await checkAnonVersion(withVersion("Anon version 0.4.11.0-beta.\n"))).toBe("0.4.11.0");
  });
  test("refuses 0.4.9.x with the .anon explanation", async () => {
    await expect(checkAnonVersion(withVersion("Anon version 0.4.9.11-live.\n"))).rejects.toThrow(/0\.4\.9\.11 is too old.*\.anon/);
  });
  test("a missing anon binary", async () => {
    await expect(checkAnonVersion(withVersion("", 127))).rejects.toThrow(/not installed/);
  });
  test("a timed-out anon --version is a failure, even with output", async () => {
    const sys = new FakeSys().onExec(() => ({ code: 0, stdout: "Anon version 0.4.10.2-live.\n", stderr: "", timedOut: true }));
    await expect(checkAnonVersion(sys)).rejects.toThrow(/timed out/);
  });
  test("unrecognised output", async () => {
    await expect(checkAnonVersion(withVersion("something else"))).rejects.toThrow(/could not read/);
  });
});
