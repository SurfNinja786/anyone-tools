import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realSys } from "../src/sys-real";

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
    expect(r).toEqual({ code: 3, stdout: "hello bar\n", stderr: "err\n" });
  });

  test("exec of a missing program returns 127 instead of throwing", async () => {
    const r = await realSys.exec("/nonexistent/anyone-host-test", []);
    expect(r.code).toBe(127);
    expect(r.stderr).toContain("ENOENT");
  });

  test("exec kills a child that outlives timeoutMs", async () => {
    const started = Date.now();
    const r = await realSys.exec("sleep", ["5"], { timeoutMs: 200 });
    expect(r.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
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
