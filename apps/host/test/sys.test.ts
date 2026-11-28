import { describe, expect, test } from "bun:test";
import { ExecError, readText, readTextIfExists, run, writeFileAtomic } from "../src/sys";
import { FakeSys } from "./helpers/fake-sys";

describe("FakeSys", () => {
  // File-system behaviour is pinned for FakeSys and realSys together in sys-contract.test.ts.

  test("resolve follows parent links, and the last one only when asked", () => {
    const sys = new FakeSys().seedFile("/real/f", "x").seedLink("/alias", "/real").seedLink("/real/l", "f");
    expect(sys.resolve("/alias/f", false)).toBe("/real/f");
    expect(sys.resolve("/alias/l", false)).toBe("/real/l");
    expect(sys.resolve("/alias/l", true)).toBe("/real/f");
    expect(() => sys.resolve("/real/f/x", false)).toThrow(/ENOTDIR/);
    expect(() => sys.resolve("/none/x", false)).toThrow(/ENOENT/);
  });

  test("resolve gives ELOOP after 40 links", () => {
    const sys = new FakeSys();
    for (let i = 0; i < 41; i++) sys.seedLink(`/l${i}`, `/l${i + 1}`);
    sys.seedFile("/l41", "end");
    expect(() => sys.resolve("/l0", true)).toThrow(/ELOOP/);
    expect(sys.resolve("/l1", true)).toBe("/l41");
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

  test("run treats a timeout as a failure even when the code looks fine", async () => {
    const sys = new FakeSys().onExec(() => ({ code: 0, stdout: "partial", stderr: "", timedOut: true }));
    const err = await run(sys, "apt-get", ["update"], { timeoutMs: 5 }).catch((e) => e);
    expect(err).toBeInstanceOf(ExecError);
    expect(err.timedOut).toBe(true);
    expect(err.message).toBe("apt-get update timed out after 5 ms: partial");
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

  test("writeFileAtomic creates its temp file exclusively and syncs the directory after the rename", async () => {
    const sys = new FakeSys().seedFile("/etc/x/conf", "old", 0o644);
    const writes: { path: string; exclusive?: boolean }[] = [];
    const realWrite = sys.writeFile.bind(sys);
    sys.writeFile = async (path, data, mode, opts) => {
      writes.push({ path, exclusive: opts?.exclusive });
      return realWrite(path, data, mode, opts);
    };
    await writeFileAtomic(sys, "/etc/x/conf", "new", 0o600);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.path).toMatch(/^\/etc\/x\/\.conf\.[0-9a-f-]{36}\.tmp$/);
    expect(writes[0]!.exclusive).toBe(true);
    expect(sys.syncedDirs).toEqual(["/etc/x"]);
  });

  test("writeFileAtomic with an owner chowns the temp file before the rename", async () => {
    const sys = new FakeSys().seedFile("/etc/x/conf", "old", 0o640);
    const seen: string[] = [];
    const chown = sys.chown.bind(sys);
    sys.chown = async (path, uid, gid) => {
      seen.push(`${path.startsWith("/etc/x/.conf.") ? "tmp" : path} ${uid}:${gid} ${await sys.exists("/etc/x/conf") ? sys.text("/etc/x/conf") : ""}`);
      return chown(path, uid, gid);
    };
    await writeFileAtomic(sys, "/etc/x/conf", "new", 0o640, { owner: { uid: 0, gid: 108 } });
    expect(seen).toEqual(["tmp 0:108 old"]); // before the rename: the old file was still in place
    expect(await sys.stat("/etc/x/conf")).toMatchObject({ mode: 0o640, uid: 0, gid: 108 });
  });

  test("writeFileAtomic removes its temp file when the rename fails", async () => {
    const sys = new FakeSys().seedDir("/etc/x/conf/inner"); // target is a non-empty dir: rename fails
    sys.seedFile("/etc/x/conf/inner/f", "");
    await expect(writeFileAtomic(sys, "/etc/x/conf", "new", 0o600)).rejects.toThrow();
    expect(await sys.readdir("/etc/x")).toEqual(["conf"]);
  });
});
