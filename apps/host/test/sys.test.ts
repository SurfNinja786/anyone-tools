import { describe, expect, test } from "bun:test";
import { ExecError, readText, readTextIfExists, run, writeFileAtomic } from "../src/sys";
import { FakeSys } from "./helpers/fake-sys";

describe("FakeSys", () => {
  test("writeFile needs an existing parent; mkdir is recursive and sets the mode", async () => {
    const sys = new FakeSys();
    await expect(sys.writeFile("/a/b.txt", "x", 0o644)).rejects.toMatchObject({ code: "ENOENT" });
    await sys.mkdir("/a/deep/er", 0o700);
    expect((await sys.stat("/a/deep/er"))?.mode).toBe(0o700);
    await sys.writeFile("/a/deep/er/f", "hi", 0o600);
    expect(await readText(sys, "/a/deep/er/f")).toBe("hi");
    expect((await sys.stat("/a/deep/er/f"))).toMatchObject({ type: "file", size: 2, mode: 0o600 });
  });

  test("readdir is sorted; rm needs recursive for a non-empty dir", async () => {
    const sys = new FakeSys().seedFile("/d/b", "").seedFile("/d/a", "").seedFile("/d/sub/c", "");
    expect(await sys.readdir("/d")).toEqual(["a", "b", "sub"]);
    await expect(sys.rm("/d")).rejects.toMatchObject({ code: "ENOTEMPTY" });
    await sys.rm("/d", { recursive: true });
    expect(await sys.exists("/d/sub/c")).toBe(false);
    await sys.rm("/missing"); // missing is fine
  });

  test("rename moves a whole tree and replaces a symlink atomically", async () => {
    const sys = new FakeSys().seedFile("/r/x/1", "one").seedLink("/r/cur", "x").seedLink("/r/tmp", "y");
    await sys.rename("/r/tmp", "/r/cur");
    expect(await sys.readlink("/r/cur")).toBe("y");
    expect(await sys.exists("/r/tmp")).toBe(false);
    await sys.rename("/r/x", "/r/z");
    expect(await readText(sys, "/r/z/1")).toBe("one");
    expect(await sys.exists("/r/x")).toBe(false);
  });

  test("stat is lstat: a symlink reports itself, a dangling link exists", async () => {
    const sys = new FakeSys().seedLink("/l", "/nowhere");
    expect((await sys.stat("/l"))?.type).toBe("symlink");
    expect(await sys.exists("/l")).toBe(true);
    expect(await sys.stat("/nope")).toBeNull();
  });

  test("exec records calls; newest matching handler wins; default succeeds", async () => {
    const sys = new FakeSys()
      .onExec((cmd) => (cmd === "nginx" ? { code: 1, stdout: "", stderr: "old" } : undefined))
      .onExec((cmd, args) => (cmd === "nginx" && args[0] === "-t" ? { code: 0, stdout: "", stderr: "ok" } : undefined));
    expect((await sys.exec("nginx", ["-t"])).stderr).toBe("ok");
    expect((await sys.exec("nginx", ["-s"])).stderr).toBe("old");
    expect((await sys.exec("true", [])).code).toBe(0);
    expect(sys.commands()).toEqual(["nginx -t", "nginx -s", "true"]);
  });
});

describe("sys helpers", () => {
  test("run returns stdout, or throws ExecError with the exit code and stderr tail", async () => {
    const sys = new FakeSys().onExec((cmd) =>
      cmd === "bad" ? { code: 3, stdout: "", stderr: "l1\nl2\nl3\nl4\nl5\nl6\n" } : { code: 0, stdout: "out\n", stderr: "" },
    );
    expect(await run(sys, "good", [])).toBe("out\n");
    const err = await run(sys, "bad", ["x"]).catch((e) => e);
    expect(err).toBeInstanceOf(ExecError);
    expect(err.code).toBe(3);
    expect(err.message).toBe("bad x failed (exit 3): l2 | l3 | l4 | l5 | l6");
  });

  test("readTextIfExists returns null only for a missing file", async () => {
    const sys = new FakeSys().seedDir("/dir");
    expect(await readTextIfExists(sys, "/none")).toBeNull();
    await expect(readTextIfExists(sys, "/dir")).rejects.toMatchObject({ code: "EISDIR" });
  });

  test("writeFileAtomic replaces the file, sets the mode, and leaves no temp file", async () => {
    const sys = new FakeSys().seedFile("/etc/x/conf", "old", 0o644);
    await writeFileAtomic(sys, "/etc/x/conf", "new", 0o600);
    expect(await readText(sys, "/etc/x/conf")).toBe("new");
    expect((await sys.stat("/etc/x/conf"))?.mode).toBe(0o600);
    expect(await sys.readdir("/etc/x")).toEqual(["conf"]);
  });

  test("writeFileAtomic removes its temp file when the rename fails", async () => {
    const sys = new FakeSys().seedDir("/etc/x/conf/inner"); // target is a non-empty dir: rename fails
    sys.seedFile("/etc/x/conf/inner/f", "");
    await expect(writeFileAtomic(sys, "/etc/x/conf", "new", 0o600)).rejects.toThrow();
    expect(await sys.readdir("/etc/x")).toEqual(["conf"]);
  });
});
