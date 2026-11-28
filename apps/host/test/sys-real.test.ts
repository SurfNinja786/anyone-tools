import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realSys } from "../src/sys-real";
import { readText } from "../src/sys";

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

  test("writeFile and mkdir get the exact mode even under umask 077", async () => {
    const old = process.umask(0o077);
    try {
      await realSys.mkdir(join(dir, "a/b"), 0o755);
      await realSys.writeFile(join(dir, "a/b/f"), "x", 0o644);
      expect((await realSys.stat(join(dir, "a/b")))?.mode).toBe(0o755);
      expect((await realSys.stat(join(dir, "a/b/f")))?.mode).toBe(0o644);
      await realSys.writeFile(join(dir, "a/b/f"), "y", 0o600); // existing file: mode still applied
      expect((await realSys.stat(join(dir, "a/b/f")))?.mode).toBe(0o600);
    } finally {
      process.umask(old);
    }
  });

  test("stat is lstat; symlink, readlink, rename over a symlink, readdir sorted", async () => {
    await realSys.mkdir(join(dir, "links"), 0o755);
    await realSys.symlink("one", join(dir, "links/cur"));
    await realSys.symlink("two", join(dir, "links/tmp"));
    expect((await realSys.stat(join(dir, "links/cur")))?.type).toBe("symlink");
    expect(await realSys.exists(join(dir, "links/cur"))).toBe(true); // dangling is still there
    await realSys.rename(join(dir, "links/tmp"), join(dir, "links/cur"));
    expect(await realSys.readlink(join(dir, "links/cur"))).toBe("two");
    expect(await realSys.readdir(join(dir, "links"))).toEqual(["cur"]);
    expect(await realSys.stat(join(dir, "links/none"))).toBeNull();
  });

  test("readFile, rm recursive, missing rm is fine, now() is a timestamp", async () => {
    await realSys.writeFile(join(dir, "r.txt"), "text", 0o644);
    expect(await readText(realSys, join(dir, "r.txt"))).toBe("text");
    await realSys.mkdir(join(dir, "tree/x"), 0o755);
    await realSys.rm(join(dir, "tree"), { recursive: true });
    expect(await realSys.exists(join(dir, "tree"))).toBe(false);
    await realSys.rm(join(dir, "never-existed"));
    expect(Math.abs(realSys.now() - Date.now())).toBeLessThan(1000);
  });
});
