import { describe, expect, test } from "bun:test";
import { PATHS } from "../src/paths";
import { SETUP_RERUN_HINT } from "../src/system/systemd";
import { join } from "node:path";
import { parseArgs, runCli } from "../src/cli";
import { COMMANDS } from "../src/commands";
import { updateCommand } from "../src/commands/update";
import { crashOnce, flushThenExit, installBrokenPipeExit, isBrokenPipe, parseSudoUid, type Ctx } from "../src/context";
import { VERSION } from "../src/version";
import { makeCtx } from "./helpers/ctx";

const MAIN = join(import.meta.dir, "../src/main.ts");

function runMain(args: string[]) {
  const env = { ...process.env, JOURNAL_STREAM: "" };
  const p = Bun.spawnSync([process.execPath, MAIN, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

/** Throws on any use: --version must not touch the system, the network, the state or a lock. */
function untouchable<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_t, prop) {
      throw new Error(`--version touched ${name}.${String(prop)}`);
    },
  });
}

describe("COMMANDS", () => {
  test("every spec command plus the hidden watchdog", () => {
    expect(Object.keys(COMMANDS).sort()).toEqual(["alerts", "backup-keys", "name", "publish", "setup", "status", "uninstall", "update", "watchdog"]);
  });
});

describe("update command", () => {
  test("needs root", async () => {
    await expect(updateCommand(makeCtx({ uid: 1000 }).ctx, parseArgs(["update"]))).rejects.toThrow(/needs root/);
  });
  test("runs the real runUpdate: refuses while REPO is unset, before any network use", async () => {
    const t = makeCtx();
    await expect(updateCommand(t.ctx, parseArgs(["update", "--yes"]))).rejects.toThrow(/release repository/);
    expect(t.net.gets).toEqual([]);
  });
  test("prints the setup hint first when the installed watchdog unit is not this version's (final review M6)", async () => {
    const t = makeCtx();
    t.sys.seedFile(PATHS.watchdogService, "# Managed by anyone-host (an older version)\n", 0o644);
    await expect(updateCommand(t.ctx, parseArgs(["update", "--yes"]))).rejects.toThrow(/release repository/);
    expect(t.out.join("\n")).toContain(SETUP_RERUN_HINT);
    const clean = makeCtx();
    await expect(updateCommand(clean.ctx, parseArgs(["update", "--yes"]))).rejects.toThrow(/release repository/);
    expect(clean.out.join("\n")).not.toContain(SETUP_RERUN_HINT);
  });
  test("an unsupported architecture is a usage error", async () => {
    await expect(updateCommand(makeCtx({ arch: "ia32" }).ctx, parseArgs(["update"]))).rejects.toThrow(/unsupported architecture/);
  });
  test("extra arguments are a usage error", async () => {
    await expect(updateCommand(makeCtx().ctx, parseArgs(["update", "now"]))).rejects.toThrow(/usage/);
  });
});

describe("--version has no side effects (M13)", () => {
  test("prints exactly the version without touching sys, net, the Anyone network, the log or the prompt", async () => {
    const out: string[] = [];
    const ctx: Ctx = {
      ...makeCtx().ctx,
      sys: untouchable("sys"),
      net: untouchable("net"),
      anyone: untouchable("anyone"),
      log: () => {
        throw new Error("--version logged");
      },
      io: { out: (t) => void out.push(t), err: () => {}, prompt: () => Promise.reject(new Error("prompted")), interactive: true },
    };
    for (const argv of [["--version"], ["-V"], ["status", "--version"]]) expect(await runCli(argv, ctx, COMMANDS)).toBe(0);
    expect(out).toEqual([`anyone-host ${VERSION}`, `anyone-host ${VERSION}`, `anyone-host ${VERSION}`]);
  });
});

describe("parseSudoUid", () => {
  test("a non-negative integer, else null", () => {
    expect(parseSudoUid("1000")).toBe(1000);
    expect(parseSudoUid("0")).toBe(0);
    expect(parseSudoUid("4294967294")).toBe(4294967294);
    expect(parseSudoUid("4294967295")).toBeNull(); // (uid_t)-1, "no user"
    for (const bad of [undefined, "", "-1", "1e3", "12a", " 5", "99999999999"]) expect(parseSudoUid(bad)).toBeNull();
  });
});

describe("main.ts (subprocess)", () => {
  test("--version prints exactly `anyone-host X.Y.Z` and a newline", () => {
    expect(runMain(["--version"])).toEqual({ code: 0, out: `anyone-host ${VERSION}\n`, err: "" });
  });
  test("--help and an unknown command", () => {
    const help = runMain(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: sudo anyone-host <command>");
    const r = runMain(["frobnicate"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('unknown command "frobnicate"');
  });
  test.skipIf(process.getuid?.() === 0)("a root-only command as a normal user exits 1 with a clear message", () => {
    for (const cmd of ["status", "watchdog", "update", "setup"]) {
      const r = runMain([cmd]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("needs root");
    }
  });
});

describe("broken pipe (E2E run 1: `status | head`)", () => {
  test("isBrokenPipe matches EPIPE only", () => {
    expect(isBrokenPipe(Object.assign(new Error("x"), { code: "EPIPE" }))).toBe(true);
    expect(isBrokenPipe(Object.assign(new Error("x"), { code: "EIO" }))).toBe(false);
    expect(isBrokenPipe("EPIPE")).toBe(false);
    expect(isBrokenPipe(null)).toBe(false);
  });
  test("an EPIPE from a closed reader exits 141 quietly; other errors are left to the crash handler", () => {
    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    const proc = { on: (ev: string, fn: (e: unknown) => void) => ((listeners[ev] ??= []).push(fn), proc) };
    const exits: number[] = [];
    installBrokenPipeExit(proc, (c) => exits.push(c));
    for (const fn of listeners.uncaughtException ?? []) fn(Object.assign(new Error("w"), { code: "EPIPE" }));
    for (const fn of listeners.unhandledRejection ?? []) fn(Object.assign(new Error("w"), { code: "EPIPE" }));
    expect(exits).toEqual([141, 141]);
    for (const fn of listeners.uncaughtException ?? []) fn(new Error("real bug"));
    expect(exits).toEqual([141, 141]);
  });
});

describe("flushThenExit (B15)", () => {
  test("exits only after every stream has flushed its pending writes", async () => {
    const events: string[] = [];
    const stream = (name: string) => ({
      write: (_chunk: string, cb: () => void) => {
        setTimeout(() => (events.push(`${name} flushed`), cb()), 5);
        return false;
      },
    });
    await flushThenExit([stream("stdout"), stream("stderr")], (code) => void events.push(`exit ${code}`), 3);
    expect(events).toEqual(["stdout flushed", "stderr flushed", "exit 3"]);
  });
});

describe("crashOnce", () => {
  test("a second crash while the first is flushing is neither logged nor exits again", () => {
    const logs: string[] = [];
    const exits: number[] = [];
    const c = crashOnce((_l, m) => void logs.push(m), (code) => void exits.push(code));
    c.log("error", "unhandledRejection: first");
    c.exit(1);
    c.log("error", "unhandledRejection: second, during the flush");
    c.exit(1);
    expect(logs).toEqual(["unhandledRejection: first"]);
    expect(exits).toEqual([1]);
  });
});
