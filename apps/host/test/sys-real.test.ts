import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealSys, EXEC_TRUNCATED_MARKER, MAX_EXEC_OUTPUT_BYTES, realSys } from "../src/sys-real";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "anyone-host-sys-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("realSys", () => {
  test("exec returns code, stdout and stderr, and passes stdin and env", async () => {
    const r = await realSys.exec("sh", ["-c", 'read x; echo "$x $FOO"; echo err >&2; exit 3'], {
      input: "hello\n",
      env: { FOO: "bar" },
    });
    expect(r).toEqual({ code: 3, stdout: "hello bar\n", stderr: "err\n", timedOut: false });
  });

  test("exec of a missing program returns 127 instead of throwing", async () => {
    const r = await realSys.exec("/nonexistent/anyone-host-test", []);
    expect(r.code).toBe(127);
    expect(r.stderr).toContain("ENOENT");
  });

  test("exec of a file that is not executable returns 126", async () => {
    const script = join(dir, "not-executable.sh");
    await writeFile(script, "#!/bin/sh\necho hi\n", { mode: 0o644 });
    const r = await realSys.exec(script, []);
    expect(r.code).toBe(126);
    expect(r.stderr).toContain("EACCES");
  });

  test("exec's deadline covers output held open by a background child", async () => {
    const started = Date.now();
    const r = await realSys.exec("sh", ["-c", "sleep 3 & echo hi"], { timeoutMs: 200 });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(r).toMatchObject({ code: 124, timedOut: true });
  });

  test("exec sends SIGKILL to a child that ignores SIGTERM", async () => {
    const sys = createRealSys({ killGraceMs: 300 });
    const started = Date.now();
    const r = await sys.exec("sh", ["-c", "trap '' TERM; sleep 10"], { timeoutMs: 200 });
    expect(Date.now() - started).toBeLessThan(7000);
    expect(r).toMatchObject({ code: 124, timedOut: true });
  });

  test("exec caps stdout and stderr at 1 MiB each, with a marker", async () => {
    const r = await realSys.exec("sh", ["-c", "head -c 3000000 /dev/zero | tr '\\0' a; head -c 2000000 /dev/zero | tr '\\0' b >&2"]);
    expect(r.code).toBe(0);
    expect(r.timedOut).toBe(false);
    for (const [text, ch] of [[r.stdout, "a"], [r.stderr, "b"]] as const) {
      expect(text.startsWith(ch.repeat(MAX_EXEC_OUTPUT_BYTES))).toBe(true);
      expect(text.slice(MAX_EXEC_OUTPUT_BYTES)).toBe(EXEC_TRUNCATED_MARKER);
    }
  });

  test("exec runs with a fixed environment: nothing inherited but JOURNAL_STREAM", async () => {
    const saved = { j: process.env.JOURNAL_STREAM, c: process.env.ANYONE_HOST_CANARY };
    process.env.JOURNAL_STREAM = "8:12345";
    process.env.ANYONE_HOST_CANARY = "leaked";
    try {
      const r = await realSys.exec("env", [], { env: { FOO: "bar", LANG: "C.UTF-8" } });
      const vars = Object.fromEntries(
        r.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
      );
      expect(vars).toEqual({
        PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
        LC_ALL: "C",
        LANG: "C.UTF-8",
        HOME: "/root",
        JOURNAL_STREAM: "8:12345",
        FOO: "bar",
      });
    } finally {
      for (const [k, v] of [["JOURNAL_STREAM", saved.j], ["ANYONE_HOST_CANARY", saved.c]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  // File-system behaviour is pinned for realSys and FakeSys together in sys-contract.test.ts.

  test("now() is a timestamp", () => {
    expect(Math.abs(realSys.now() - Date.now())).toBeLessThan(1000);
  });
});

describe("realSys.withLock stale locks", () => {
  const DEAD_PID = 0x3ffffffe; // above any Linux pid_max, so never alive
  const lockPath = () => join(dir, `stale-${crypto.randomUUID()}.lock`);

  test("takes over a lock whose pid is dead and that is over an hour old", async () => {
    const lock = lockPath();
    await writeFile(lock, `${DEAD_PID}\n`);
    const old = new Date(Date.now() - 2 * 3600_000);
    await utimes(lock, old, old);
    expect(await realSys.withLock(lock, async () => readFile(lock, "utf8"))).toBe(`${process.pid}\n`);
    expect(await realSys.exists(lock)).toBe(false);
  });

  test("leaves a dead pid's lock alone while it is under an hour old", async () => {
    const lock = lockPath();
    await writeFile(lock, `${DEAD_PID}\n`);
    await expect(realSys.withLock(lock, async () => "x", { timeoutMs: 150 })).rejects.toMatchObject({ code: "EBUSY" });
  });

  test("leaves a live pid's lock alone however old it is", async () => {
    const lock = lockPath();
    await writeFile(lock, `${process.pid}\n`);
    const old = new Date(Date.now() - 2 * 3600_000);
    await utimes(lock, old, old);
    await expect(realSys.withLock(lock, async () => "x", { timeoutMs: 150 })).rejects.toMatchObject({ code: "EBUSY" });
  });
});
