import { describe, expect, test } from "bun:test";
import { PATHS } from "../src/paths";
import {
  anonrcBlock,
  AnonrcError,
  applyAnonrc,
  findIncludes,
  findNonAnonymousSettings,
  findRelaySettings,
  hasBlock,
  mergeAnonrc,
  removeBlock,
  restoreAnonrc,
  unapplyAnonrc,
  VERIFY_ARGS,
} from "../src/system/anonrc";
import { FakeSys } from "./helpers/fake-sys";

const STOCK = "## Configuration file for a typical Anon user\n#SocksPort 9050\n#ORPort 9001\n";
const USER = "SocksPort 9150\nLog notice file /var/log/anon/notices.log\n";

describe("anonrcBlock", () => {
  test("only HiddenServiceDir and HiddenServicePort, client-only", () => {
    const b = anonrcBlock(8091);
    expect(b.startsWith("# BEGIN anyone-host\n")).toBe(true);
    expect(b.endsWith("# END anyone-host\n")).toBe(true);
    expect(b).toContain("HiddenServiceDir /var/lib/anon/anyone-site/\n");
    expect(b).toContain("HiddenServicePort 80 127.0.0.1:8091\n");
    const settings = b.split("\n").filter((l) => l && !l.startsWith("#"));
    expect(settings).toEqual(["HiddenServiceDir /var/lib/anon/anyone-site/", "HiddenServicePort 80 127.0.0.1:8091"]);
  });
});

describe("mergeAnonrc", () => {
  test("an empty file becomes just the block", () => {
    expect(mergeAnonrc("", 8091)).toBe(anonrcBlock(8091));
  });
  test("the stock file keeps every line, then a blank line, then the block", () => {
    expect(mergeAnonrc(STOCK, 8091)).toBe(STOCK + "\n" + anonrcBlock(8091));
  });
  test("existing user config is kept exactly", () => {
    const merged = mergeAnonrc(USER, 8091);
    expect(merged.startsWith(USER)).toBe(true);
    expect(merged.split("# BEGIN anyone-host").length).toBe(2);
  });
  test("idempotent: merging twice equals merging once", () => {
    const once = mergeAnonrc(USER, 8091);
    expect(mergeAnonrc(once, 8091)).toBe(once);
  });
  test("a new port replaces the block instead of adding one", () => {
    const moved = mergeAnonrc(mergeAnonrc(USER, 8091), 8092);
    expect(moved).toContain("127.0.0.1:8092");
    expect(moved).not.toContain("127.0.0.1:8091");
    expect(moved.split("# BEGIN anyone-host").length).toBe(2);
  });
  test("a block in the middle is moved to the end, user lines after it are kept", () => {
    const middle = `A 1\n${anonrcBlock(8091)}B 2\n`;
    expect(mergeAnonrc(middle, 8091)).toBe(`A 1\nB 2\n\n${anonrcBlock(8091)}`);
  });
  test("CRLF line endings around the markers still match", () => {
    const crlf = anonrcBlock(8091).replaceAll("\n", "\r\n");
    expect(hasBlock(crlf)).toBe(true);
  });
  test("a BEGIN without END, an END without BEGIN, or two blocks is an error", () => {
    expect(() => mergeAnonrc("# BEGIN anyone-host\nX 1\n", 8091)).toThrow(AnonrcError);
    expect(() => mergeAnonrc("X 1\n# END anyone-host\n", 8091)).toThrow(AnonrcError);
    expect(() => mergeAnonrc(anonrcBlock(1) + anonrcBlock(2), 8091)).toThrow(AnonrcError);
  });
});

describe("removeBlock", () => {
  test("gives back the original content", () => {
    expect(removeBlock(mergeAnonrc(USER, 8091))).toBe(USER);
    expect(removeBlock(mergeAnonrc("", 8091))).toBe("");
    expect(removeBlock(USER)).toBe(USER);
  });
});

describe("findRelaySettings", () => {
  test("flags relay and exit settings, ignores comments, zeros and our block", () => {
    const text = [
      "#ORPort 9001",
      "ORPort 0",
      "orport 443",
      "ExitRelay 1",
      "ExitRelay 0",
      "ExitPolicy accept *:80",
      "ExitPolicy reject *:*",
      "BridgeRelay 1",
      "DirPort 9030",
      "DirPort 0",
      "SocksPort 9050",
    ].join("\n");
    expect(findRelaySettings(text)).toEqual(["orport 443", "ExitRelay 1", "ExitPolicy accept *:80", "BridgeRelay 1", "DirPort 9030"]);
    expect(findRelaySettings(STOCK)).toEqual([]);
  });
  test("a leading + or / on the key is stripped", () => {
    expect(findRelaySettings("+ORPort 9001\n/ORPort 9001\n+SocksPort 9150\n")).toEqual(["+ORPort 9001", "/ORPort 9001"]);
  });
  test("an inline # comment is not part of the value", () => {
    expect(findRelaySettings("ORPort 0 # off\nDirPort 0 #x\nExitRelay 0 # no\n")).toEqual([]);
    expect(findRelaySettings("ORPort 9001 # on\n")).toEqual(["ORPort 9001 # on"]);
  });
  test("keys match in any case", () => {
    expect(findRelaySettings("oRpOrT 443\nexitRELAY 1\nEXITPOLICY ACCEPT *:*\nbridgerelay 1\n")).toHaveLength(4);
  });
});

describe("findNonAnonymousSettings and findIncludes", () => {
  test("non-anonymous hidden-service modes are found, in any case, outside our block", () => {
    const text = "HiddenServiceNonAnonymousMode 1\nhiddenservicesinglehopmode 1 # fast\nHiddenServiceSingleHopMode 0\n";
    expect(findNonAnonymousSettings(text)).toEqual(["HiddenServiceNonAnonymousMode 1", "hiddenservicesinglehopmode 1 # fast"]);
    expect(findNonAnonymousSettings(STOCK)).toEqual([]);
  });
  test("%include lines are found; comments are not", () => {
    expect(findIncludes("%include /etc/anon/anonrc.d\n# %include /x\n%INCLUDE /y\n")).toEqual(["%include /etc/anon/anonrc.d", "%INCLUDE /y"]);
  });
});

function sysWith(anonrc: string | null, verify: { code: number; stderr?: string } = { code: 0 }) {
  const sys = new FakeSys().onExec((cmd, args) =>
    cmd === PATHS.anonBin && args.includes("--verify-config") ? { code: verify.code, stdout: "", stderr: verify.stderr ?? "" } : undefined,
  );
  if (anonrc !== null) sys.seedFile(PATHS.anonrc, anonrc);
  return sys;
}

describe("applyAnonrc", () => {
  test("backs up the original once, writes the block, runs verify-config with the unit's arguments", async () => {
    const sys = sysWith(STOCK);
    const r = await applyAnonrc(sys, 8091);
    expect(r).toEqual({ changed: true, previous: STOCK, warnings: [] });
    expect(sys.text(PATHS.anonrcBackup)).toBe(STOCK);
    expect(sys.text(PATHS.anonrc)).toBe(mergeAnonrc(STOCK, 8091));
    expect(sys.commands()).toEqual([[PATHS.anonBin, ...VERIFY_ARGS].join(" ")]);
    expect(VERIFY_ARGS).toEqual(["--defaults-anonrc", PATHS.anonDefaults, "-f", PATHS.anonrc, "--verify-config"]);
  });

  test("a second run changes nothing and never overwrites the first backup", async () => {
    const sys = sysWith(STOCK);
    await applyAnonrc(sys, 8091);
    sys.seedFile(PATHS.anonrc, mergeAnonrc(STOCK + "Extra 1\n", 8091)); // owner edited outside the block
    expect((await applyAnonrc(sys, 8091)).changed).toBe(false);
    expect(sys.text(PATHS.anonrcBackup)).toBe(STOCK);
  });

  test("refuses a relay config and leaves the file untouched", async () => {
    const sys = sysWith("ORPort 9001\nNickname relay\n");
    await expect(applyAnonrc(sys, 8091)).rejects.toThrow(/relay settings.*ORPort 9001/);
    expect(sys.text(PATHS.anonrc)).toBe("ORPort 9001\nNickname relay\n");
    expect(await sys.exists(PATHS.anonrcBackup)).toBe(false);
  });

  test("refuses +ORPort and /ORPort", async () => {
    await expect(applyAnonrc(sysWith("+ORPort 9001\n"), 8091)).rejects.toThrow(/relay settings.*\+ORPort 9001/);
    await expect(applyAnonrc(sysWith("/ORPort 9001\n"), 8091)).rejects.toThrow(/relay settings.*\/ORPort 9001/);
  });

  test("accepts ORPort 0 with an inline comment", async () => {
    expect((await applyAnonrc(sysWith("ORPort 0 # x\n"), 8091)).changed).toBe(true);
  });

  test("refuses a %include, which it cannot check, and changes nothing", async () => {
    const sys = sysWith("%include /etc/anon/anonrc.d\n");
    const before = sys.paths();
    await expect(applyAnonrc(sys, 8091)).rejects.toThrow(
      "anyone-host can't check included files for relay settings. Remove the %include or move those settings into anonrc, then run setup again.",
    );
    expect(sys.paths()).toEqual(before);
    expect(sys.text(PATHS.anonrc)).toBe("%include /etc/anon/anonrc.d\n");
  });

  test("refuses non-anonymous hidden-service modes, saying they reveal the server's location", async () => {
    await expect(applyAnonrc(sysWith("HiddenServiceNonAnonymousMode 1\n"), 8091)).rejects.toThrow(
      /HiddenServiceNonAnonymousMode 1.*reveal this server's location/,
    );
    await expect(applyAnonrc(sysWith("HiddenServiceSingleHopMode 1\n"), 8091)).rejects.toThrow(/reveal this server's location/);
  });

  test("warns, but goes on, when another anon instance is configured", async () => {
    const sys = sysWith(STOCK).seedFile(`${PATHS.anonInstancesDir}/relay/anonrc`, "ORPort 9001\n");
    const r = await applyAnonrc(sys, 8091);
    expect(r.changed).toBe(true);
    expect(r.warnings).toEqual(["another anon instance is configured; anyone-host only checks /etc/anon/anonrc"]);
    expect(PATHS.anonInstancesDir).toBe("/etc/anon/instances");
    const empty = sysWith(STOCK).seedDir(PATHS.anonInstancesDir);
    expect((await applyAnonrc(empty, 8091)).warnings).toEqual([]);
  });

  test("when anon rejects the new config, the previous file is put back", async () => {
    const sys = sysWith(USER, { code: 1, stderr: "[warn] Failed to parse/validate config" });
    await expect(applyAnonrc(sys, 8091)).rejects.toThrow(/anon rejected.*Failed to parse/);
    expect(sys.text(PATHS.anonrc)).toBe(USER);
  });

  test("a verify-config that times out is a failure and the previous file is put back", async () => {
    const sys = new FakeSys()
      .seedFile(PATHS.anonrc, USER)
      .onExec((cmd) => (cmd === PATHS.anonBin ? { code: 124, stdout: "", stderr: "", timedOut: true } : undefined));
    await expect(applyAnonrc(sys, 8091)).rejects.toThrow(/could not check.*timed out.*previous config was put back/);
    expect(sys.text(PATHS.anonrc)).toBe(USER);
  });

  test("a missing anonrc is created, with no backup", async () => {
    const sys = sysWith(null);
    expect(await applyAnonrc(sys, 8091)).toEqual({ changed: true, previous: null, warnings: [] });
    expect(sys.text(PATHS.anonrc)).toBe(anonrcBlock(8091));
    expect(await sys.exists(PATHS.anonrcBackup)).toBe(false);
  });
});

describe("restoreAnonrc / unapplyAnonrc", () => {
  test("restoreAnonrc(null) removes a file this run created", async () => {
    const sys = sysWith(anonrcBlock(8091));
    await restoreAnonrc(sys, null);
    expect(await sys.exists(PATHS.anonrc)).toBe(false);
  });
  test("unapplyAnonrc removes only our block and verifies", async () => {
    const sys = sysWith(mergeAnonrc(USER, 8091));
    expect(await unapplyAnonrc(sys)).toBe(true);
    expect(sys.text(PATHS.anonrc)).toBe(USER);
    expect(sys.commands().length).toBe(1);
    expect(await unapplyAnonrc(sys)).toBe(false);
  });
});
