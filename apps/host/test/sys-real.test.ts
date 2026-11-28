import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRealSys, EXEC_TRUNCATED_MARKER, MAX_EXEC_OUTPUT_BYTES, parseStatStartTime, procStartTime, realSys } from "../src/sys-real";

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

  test("exec returns the real exit code soon after the child exits, even if a grandchild holds the pipe", async () => {
    const started = Date.now();
    const r = await realSys.exec("sh", ["-c", "sleep 4 & echo hi"], { timeoutMs: 10_000 });
    expect(Date.now() - started).toBeLessThan(3500);
    expect(r).toEqual({ code: 0, stdout: "hi\n", stderr: "", timedOut: false });
  });

  test("a child killed by a signal returns 128 + the signal number", async () => {
    expect(await realSys.exec("sh", ["-c", "kill -TERM $$"])).toMatchObject({ code: 143, timedOut: false });
    expect(await realSys.exec("sh", ["-c", "kill -KILL $$"])).toMatchObject({ code: 137, timedOut: false });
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

  test("chmod refuses anything that is not a regular file or a directory, before opening it", async () => {
    const fifo = join(dir, `fifo-${crypto.randomUUID()}`);
    expect((await realSys.exec("mkfifo", ["-m", "600", fifo])).code).toBe(0);
    await expect(realSys.chmod(fifo, 0o666)).rejects.toMatchObject({ code: "EINVAL" });
    expect((await realSys.stat(fifo))?.mode).toBe(0o600);
  });

  test("copyFileNoFollow stops at maxBytes while copying, even when fstat said the file was small", async () => {
    // /proc files are regular files whose fstat size is 0, so only the running total can catch them.
    const dst = join(dir, `grew-${crypto.randomUUID()}`);
    expect((await realSys.stat("/proc/self/status"))?.size).toBe(0);
    await expect(realSys.copyFileNoFollow("/proc/self/status", dst, 0o600, { maxBytes: 10 })).rejects.toMatchObject({ code: "EFBIG" });
    expect(await realSys.exists(dst)).toBe(false);
  });

  // File-system behaviour is pinned for realSys and FakeSys together in sys-contract.test.ts.

  test("now() is a timestamp", () => {
    expect(Math.abs(realSys.now() - Date.now())).toBeLessThan(1000);
  });
});

describe("realSys.withLock stale locks", () => {
  const DEAD_PID = 0x3ffffffe; // above any Linux pid_max, so never alive
  const lockPath = () => join(dir, `stale-${crypto.randomUUID()}.lock`);
  const twoHoursAgo = () => new Date(Date.now() - 2 * 3600_000);

  test("procStartTime reads field 22 of /proc/<pid>/stat, after the last ')'", async () => {
    const mine = await procStartTime(process.pid);
    expect(mine).toMatch(/^\d+$/);
    expect(await procStartTime(process.pid)).toBe(mine);
    expect(await procStartTime(DEAD_PID)).toBeNull();
    expect(parseStatStartTime("123 (a) b) c) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 777 19 20")).toBe("777");
    expect(parseStatStartTime("garbage")).toBeNull();
  });

  test("the lock holds our pid and start time", async () => {
    const lock = lockPath();
    expect(await realSys.withLock(lock, async () => readFile(lock, "utf8"))).toBe(`${process.pid} ${await procStartTime(process.pid)}\n`);
    expect(await realSys.exists(lock)).toBe(false);
  });

  test("a dead pid's lock is stale at once, whatever its age", async () => {
    const lock = lockPath();
    await writeFile(lock, `${DEAD_PID} 12345\n`);
    const started = Date.now();
    expect(await realSys.withLock(lock, async () => "got it", { timeoutMs: 200 })).toBe("got it");
    expect(Date.now() - started).toBeLessThan(150);
  });

  test("a live pid with a different start time (a reused pid) is stale", async () => {
    const lock = lockPath();
    await writeFile(lock, `${process.pid} 1\n`);
    expect(await realSys.withLock(lock, async () => "got it", { timeoutMs: 200 })).toBe("got it");
  });

  test("a live pid with its own start time is respected however old the file is", async () => {
    const lock = lockPath();
    await writeFile(lock, `${process.pid} ${await procStartTime(process.pid)}\n`);
    await utimes(lock, twoHoursAgo(), twoHoursAgo());
    await expect(realSys.withLock(lock, async () => "x", { timeoutMs: 150 })).rejects.toMatchObject({ code: "EBUSY" });
  });

  test("a live pid whose lock says start time 0 (its own was unreadable) is unknown, so respected", async () => {
    const lock = lockPath();
    await writeFile(lock, `${process.pid} 0\n`);
    await expect(realSys.withLock(lock, async () => "x", { timeoutMs: 150 })).rejects.toMatchObject({ code: "EBUSY" });
  });

  test("a dead pid's lock with start time 0 is still stale at once", async () => {
    const lock = lockPath();
    await writeFile(lock, `${DEAD_PID} 0\n`);
    expect(await realSys.withLock(lock, async () => "got it", { timeoutMs: 200 })).toBe("got it");
  });

  test("an empty or unreadable lock is respected for 30 s, then stale", async () => {
    const lock = lockPath();
    await writeFile(lock, "");
    await expect(realSys.withLock(lock, async () => "x", { timeoutMs: 150 })).rejects.toMatchObject({ code: "EBUSY" });
    const old = new Date(Date.now() - 31_000);
    await utimes(lock, old, old);
    expect(await realSys.withLock(lock, async () => "got it", { timeoutMs: 200 })).toBe("got it");
  });

  test("Ctrl-C (SIGINT), SIGTERM and SIGHUP while holding a lock remove it and exit 130, 143 and 129", async () => {
    const sysPath = join(import.meta.dir, "../src/sys-real.ts");
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
      const lock = lockPath();
      const script = `
        import { realSys } from ${JSON.stringify(sysPath)};
        await realSys.withLock(${JSON.stringify(lock)}, async () => {
          process.kill(process.pid, ${JSON.stringify(signal)});
          await new Promise(() => {});
        });`;
      const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "pipe" });
      expect(await child.exited).toBe(code);
      expect(await realSys.exists(lock)).toBe(false);
      const started = Date.now();
      expect(await realSys.withLock(lock, async () => "next", { timeoutMs: 200 })).toBe("next");
      expect(Date.now() - started).toBeLessThan(150);
    }
  });

  test("the signal handler leaves a lock that is no longer ours alone", async () => {
    const sysPath = join(import.meta.dir, "../src/sys-real.ts");
    const lock = lockPath();
    const script = `
      import { rename, writeFile } from "node:fs/promises";
      import { realSys } from ${JSON.stringify(sysPath)};
      await realSys.withLock(${JSON.stringify(lock)}, async () => {
        await rename(${JSON.stringify(lock)}, ${JSON.stringify(lock + ".mine")});
        await writeFile(${JSON.stringify(lock)}, "someone else\\n");
        process.kill(process.pid, "SIGTERM");
        await new Promise(() => {});
      });`;
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "pipe" });
    expect(await child.exited).toBe(143);
    expect(await readFile(lock, "utf8")).toBe("someone else\n");
  });

  test("signal handlers are removed when the last lock is released", async () => {
    const counts = () => (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((s) => process.listenerCount(s));
    const before = counts();
    await realSys.withLock(lockPath(), async () => {
      await realSys.withLock(lockPath(), async () => {
        expect(counts()).toEqual(before.map((n) => n + 1));
      });
      expect(counts()).toEqual(before.map((n) => n + 1));
    });
    expect(counts()).toEqual(before);
  });
});
