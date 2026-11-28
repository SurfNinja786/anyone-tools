import { describe, expect, test } from "bun:test";
import { parseAlertServer } from "../src/alerts";
import { LIVE_SIGNERS } from "@anyone-tools/hosts-list";
import { PATHS, PUBLISH_LOCK, RUN_DIR, STATE_LOCK } from "../src/paths";
import { defaultState, loadState, saveState, StateError, updateState, updateStateIfExists, validateState, type HostState } from "../src/state";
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
    networkStreak: 3,
    lastRestartAt: 1_699_999_000_000,
    restartBackoffMs: 3_600_000,
  };
}

describe("validateState", () => {
  test("accepts the default and a full state", () => {
    expect(validateState(defaultState())).toEqual(defaultState());
    expect(validateState(full())).toEqual(full());
  });

  test("a state file from before the watchdog fields gets their defaults", () => {
    const old: Record<string, unknown> = { ...full() };
    delete old.networkStreak;
    delete old.lastRestartAt;
    delete old.restartBackoffMs;
    expect(validateState(old)).toMatchObject({ networkStreak: 0, lastRestartAt: null, restartBackoffMs: 0 });
    expect(defaultState()).toMatchObject({ networkStreak: 0, lastRestartAt: null, restartBackoffMs: 0 });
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
    ["server on plain http (clearnet)", (s) => ((s.alerts as Record<string, unknown>).server = "http://ntfy.sh")],
    ["server with another scheme", (s) => ((s.alerts as Record<string, unknown>).server = "ftp://ntfy.sh")],
    ["server that is not a URL", (s) => ((s.alerts as Record<string, unknown>).server = "ntfy.sh")],
    ["server with a short .anyone name", (s) => ((s.alerts as Record<string, unknown>).server = "http://mysite.anyone")],
    ["server .anyone with a bad checksum", (s) => ((s.alerts as Record<string, unknown>).server = `http://${ADDRESS.replace(/^./, ADDRESS[0] === "a" ? "b" : "a")}`)],
    ["server with credentials", (s) => ((s.alerts as Record<string, unknown>).server = "https://u:p@ntfy.sh")],
    ["server with a path", (s) => ((s.alerts as Record<string, unknown>).server = "https://ntfy.sh/topic")],
    ["lastAlertAt a string", (s) => (s.lastAlertAt = "yesterday")],
    ["unknown outcome", (s) => ((s.lastCheck as Record<string, unknown>).outcome = "great")],
    ["detail too long", (s) => ((s.lastCheck as Record<string, unknown>).detail = "x".repeat(2001))],
    ["disabledDefaultSite not boolean", (s) => (s.disabledDefaultSite = "yes")],
    ["networkStreak negative", (s) => (s.networkStreak = -1)],
    ["networkStreak not an integer", (s) => (s.networkStreak = 1.5)],
    ["lastRestartAt not a time", (s) => (s.lastRestartAt = "yesterday")],
    ["restartBackoffMs over 4 hours", (s) => (s.restartBackoffMs = 4 * 3_600_000 + 1)],
    ["restartBackoffMs negative", (s) => (s.restartBackoffMs = -1)],
  ];
  for (const [name, mutate] of bad) {
    test(`rejects ${name}`, () => {
      const s = full() as unknown as Record<string, unknown>;
      mutate(s);
      expect(() => validateState(name === "not an object" ? "x" : s)).toThrow(StateError);
    });
  }

  test("accepts the alert servers anyone-host can use", () => {
    for (const server of [
      "https://ntfy.sh",
      "https://ntfy.example.org:8443/",
      `http://${ADDRESS}`,
      `http://${ADDRESS.toUpperCase()}:80/`,
    ]) {
      const s = full();
      s.alerts.server = server;
      expect(validateState(s).alerts.server).toBe(server);
      expect(() => parseAlertServer(server)).not.toThrow();
    }
  });

  test("refuses exactly the alert servers the sender refuses (final review M1)", () => {
    for (const server of [
      `http://${ADDRESS}:8080`, // a .anyone server must use port 80
      `https://${ADDRESS}`, // a .anyone server is reached with http:// through the network
      "https://mysite.anyone", // a short name, not an address
      "http://ntfy.example.org", // clearnet must be https
      "https://ntfy.sh/topic",
      "https://user:pw@ntfy.sh",
      "not a url",
    ]) {
      const s = full();
      s.alerts.server = server;
      expect(() => parseAlertServer(server)).toThrow();
      expect(() => validateState(s)).toThrow(/alerts\.server/);
    }
  });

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

  test("keeps unknown top-level keys from a newer version through load and save", async () => {
    const onDisk = { ...full(), future: { nested: [1, 2] }, note: "from v2" };
    const sys = new FakeSys().seedFile(PATHS.stateFile, JSON.stringify(onDisk), 0o600);
    const loaded = await loadState(sys);
    expect(loaded.name).toBe("mysite.anyone");
    expect(JSON.stringify(loaded)).not.toContain("future"); // not part of HostState
    await saveState(sys, { ...loaded, name: "other.anyone" });
    expect(JSON.parse(sys.text(PATHS.stateFile))).toEqual({ ...onDisk, name: "other.anyone" });
  });

  test("an unknown key can never override a known one", async () => {
    const sys = new FakeSys().seedFile(PATHS.stateFile, JSON.stringify({ ...full(), extra: 1 }), 0o600);
    const loaded = await loadState(sys);
    await saveState(sys, { ...loaded, port: 9000 });
    const saved = JSON.parse(sys.text(PATHS.stateFile));
    expect(saved.port).toBe(9000);
    expect(saved.extra).toBe(1);
  });

  test("save chowns the state dir to root only when running as root", async () => {
    const sys = new FakeSys().seedDir(PATHS.stateDir, 0o700);
    await sys.chown(PATHS.stateDir, 1000, 1000);
    await saveState(sys, defaultState(), PATHS.stateFile, { asRoot: false });
    expect(await sys.stat(PATHS.stateDir)).toMatchObject({ uid: 1000, gid: 1000 });
    await saveState(sys, defaultState(), PATHS.stateFile, { asRoot: true });
    expect(await sys.stat(PATHS.stateDir)).toMatchObject({ uid: 0, gid: 0, mode: 0o700 });
  });

  test("updateState runs load-modify-save under STATE_LOCK", async () => {
    const sys = new FakeSys();
    await saveState(sys, full());
    let lockHeld = false;
    const next = await updateState(sys, async (s) => {
      lockHeld = await sys.exists(STATE_LOCK);
      return { ...s, name: "renamed.anyone" };
    });
    expect(lockHeld).toBe(true);
    expect(next.name).toBe("renamed.anyone");
    expect((await loadState(sys)).name).toBe("renamed.anyone");
    expect(await sys.exists(STATE_LOCK)).toBe(false);
  });

  test("concurrent updateState calls do not lose each other's change", async () => {
    const sys = new FakeSys();
    await saveState(sys, full());
    await Promise.all([
      updateState(sys, async (s) => (await Bun.sleep(20), { ...s, port: 9001 })),
      updateState(sys, async (s) => ({ ...s, lastAlertAt: 5 })),
    ]);
    expect(await loadState(sys)).toMatchObject({ port: 9001, lastAlertAt: 5 });
  });

  test("the publish and state locks are separate files in the runtime directory", () => {
    expect(RUN_DIR).toBe("/run/anyone-host");
    expect(STATE_LOCK).toBe("/run/anyone-host/state.lock");
    expect(PUBLISH_LOCK).toBe("/run/anyone-host/publish.lock");
  });

  test("updateState creates the runtime directory 0700 before taking the lock", async () => {
    const sys = new FakeSys();
    expect(await sys.exists(RUN_DIR)).toBe(false);
    await updateState(sys, (s) => s);
    expect((await sys.stat(RUN_DIR))?.mode).toBe(0o700);
  });

  test("updateStateIfExists does nothing and returns null when the state file is missing", async () => {
    const sys = new FakeSys();
    let called = false;
    expect(await updateStateIfExists(sys, (s) => ((called = true), s))).toBeNull();
    expect(called).toBe(false);
    expect(await sys.exists(PATHS.stateFile)).toBe(false);
    expect(await sys.exists(PATHS.stateDir)).toBe(false);
    expect(await sys.exists(STATE_LOCK)).toBe(false);
  });

  test("updateStateIfExists updates an existing file under the lock", async () => {
    const sys = new FakeSys();
    await saveState(sys, defaultState());
    const next = await updateStateIfExists(sys, (s) => ({ ...s, lastAlertAt: 7 }));
    expect(next?.lastAlertAt).toBe(7);
    expect((await loadState(sys)).lastAlertAt).toBe(7);
    expect(await sys.exists(STATE_LOCK)).toBe(false);
  });
});

