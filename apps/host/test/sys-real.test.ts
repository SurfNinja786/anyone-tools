import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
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
