import { describe, expect, test } from "bun:test";
import { LIVE_SIGNERS } from "@anyone-tools/hosts-list";
import { PATHS } from "../src/paths";
import { defaultState, loadState, saveState, StateError, validateState, type HostState } from "../src/state";
import { FakeSys } from "./helpers/fake-sys";

const ADDRESS = LIVE_SIGNERS[0];

function full(): HostState {
  return {
    version: 1,
    port: 8091,
    address: ADDRESS,
    name: "mysite.anyone",
    alerts: { enabled: true, server: "https://ntfy.sh", topic: "abcdefghijklmnopqrstuvwx" },
    lastAlertAt: 1_700_000_000_000,
    lastCheck: { at: 1_700_000_000_000, outcome: "up", detail: "HTTP 200 in 900 ms" },
    disabledDefaultSite: true,
  };
}

describe("validateState", () => {
  test("accepts the default and a full state", () => {
    expect(validateState(defaultState())).toEqual(defaultState());
    expect(validateState(full())).toEqual(full());
  });

  test("ignores unknown keys (written by a newer version)", () => {
    expect(validateState({ ...full(), future: 1 })).toEqual(full());
  });

  const bad: [string, (s: Record<string, unknown>) => void][] = [
    ["not an object", () => {}],
    ["wrong version", (s) => (s.version = 2)],
    ["port out of range", (s) => (s.port = 80)],
    ["port not an integer", (s) => (s.port = 8091.5)],
    ["address with a bad checksum", (s) => (s.address = ADDRESS.replace(/^./, ADDRESS[0] === "a" ? "b" : "a"))],
    ["name not under .anyone", (s) => (s.name = "evil.com")],
    ["alerts not an object", (s) => (s.alerts = "on")],
    ["topic of the wrong shape while enabled", (s) => ((s.alerts as Record<string, unknown>).topic = "short")],
    ["server too long", (s) => ((s.alerts as Record<string, unknown>).server = "https://" + "a".repeat(3000))],
    ["lastAlertAt a string", (s) => (s.lastAlertAt = "yesterday")],
    ["unknown outcome", (s) => ((s.lastCheck as Record<string, unknown>).outcome = "great")],
    ["detail too long", (s) => ((s.lastCheck as Record<string, unknown>).detail = "x".repeat(2001))],
    ["disabledDefaultSite not boolean", (s) => (s.disabledDefaultSite = "yes")],
  ];
  for (const [name, mutate] of bad) {
    test(`rejects ${name}`, () => {
      const s = full() as unknown as Record<string, unknown>;
      mutate(s);
      expect(() => validateState(name === "not an object" ? "x" : s)).toThrow(StateError);
    });
  }

  test("a disabled alert config may have an empty topic", () => {
    const s = full();
    s.alerts = { enabled: false, server: "https://ntfy.sh", topic: "" };
    expect(validateState(s).alerts.topic).toBe("");
  });
});

describe("loadState / saveState", () => {
  test("a missing file gives the default state", async () => {
    expect(await loadState(new FakeSys())).toEqual(defaultState());
  });

  test("save creates the dir 0700 and the file 0600; load reads it back", async () => {
    const sys = new FakeSys();
    await saveState(sys, full());
    expect((await sys.stat(PATHS.stateDir))?.mode).toBe(0o700);
    expect((await sys.stat(PATHS.stateFile))?.mode).toBe(0o600);
    expect(await loadState(sys)).toEqual(full());
    expect(await sys.readdir(PATHS.stateDir)).toEqual(["config.json"]); // no temp file left
  });

  test("save tightens a state dir that was too open", async () => {
    const sys = new FakeSys().seedDir(PATHS.stateDir, 0o755);
    await saveState(sys, defaultState());
    expect((await sys.stat(PATHS.stateDir))?.mode).toBe(0o700);
  });

  test("corrupt JSON raises StateError naming the file", async () => {
    const sys = new FakeSys().seedFile(PATHS.stateFile, "{not json", 0o600);
    const err = await loadState(sys).catch((e) => e);
    expect(err).toBeInstanceOf(StateError);
    expect(err.message).toContain(PATHS.stateFile);
    expect(err.message).toContain("not valid JSON");
  });

  test("valid JSON with an invalid schema raises StateError", async () => {
    const sys = new FakeSys().seedFile(PATHS.stateFile, JSON.stringify({ version: 1, port: "x" }), 0o600);
    await expect(loadState(sys)).rejects.toThrow(StateError);
  });
});
