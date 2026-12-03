import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readText, type Sys } from "../src/sys";
import { realSys } from "../src/sys-real";
import { FakeSys } from "./helpers/fake-sys";

/**
 * One contract, two implementations: every case here runs against realSys (in a fresh tmpdir per
 * test) and FakeSys. When they disagree, FakeSys is the one to fix, because later phases test
 * against the fake and run against the real thing.
 */

interface Env {
  sys: Sys;
  root: string;
  cleanup: () => Promise<void>;
}

const impls: { name: string; real: boolean; setup: () => Promise<Env> }[] = [
  {
    name: "realSys",
    real: true,
    async setup() {
      const root = await mkdtemp(join(tmpdir(), "anyone-host-contract-"));
      return { sys: realSys, root, cleanup: () => rm(root, { recursive: true, force: true }) };
    },
  },
  {
    name: "FakeSys",
    real: false,
    async setup() {
      const sys = new FakeSys();
      await sys.mkdir("/work", 0o755);
      return { sys, root: "/work", cleanup: async () => {} };
    },
  },
];

async function withUmask<T>(mask: number, fn: () => Promise<T>): Promise<T> {
  const old = process.umask(mask);
  try {
    return await fn();
  } finally {
    process.umask(old);
  }
}

const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;

for (const impl of impls) {
  describe(`Sys contract: ${impl.name}`, () => {
    let env: Env;
    let sys: Sys;
    const p = (rel: string) => join(env.root, rel);
    beforeEach(async () => {
      env = await impl.setup();
      sys = env.sys;
    });
    afterEach(async () => {
      await env.cleanup();
    });

    describe("writeFile", () => {
      test("creates with exactly `mode` under umask 077, and an existing file takes the new mode", async () => {
        await withUmask(0o077, async () => {
          await sys.writeFile(p("f"), "x", 0o644);
          expect((await sys.stat(p("f")))?.mode).toBe(0o644);
          await sys.writeFile(p("f"), "yz", 0o600);
          expect(await sys.stat(p("f"))).toMatchObject({ type: "file", size: 2, mode: 0o600 });
          expect(await readText(sys, p("f"))).toBe("yz");
        });
      });

      test("needs an existing parent", async () => {
        await expect(sys.writeFile(p("none/f"), "x", 0o644)).rejects.toMatchObject({ code: "ENOENT" });
      });

      test("refuses a directory with EISDIR", async () => {
        await sys.mkdir(p("d"), 0o755);
        await expect(sys.writeFile(p("d"), "x", 0o644)).rejects.toMatchObject({ code: "EISDIR" });
      });

      test("refuses a symlink at the last component with ELOOP and leaves the target alone", async () => {
        await sys.writeFile(p("target"), "keep", 0o600);
        await sys.symlink(p("target"), p("link"));
        await expect(sys.writeFile(p("link"), "evil", 0o666)).rejects.toMatchObject({ code: "ELOOP" });
        expect(await readText(sys, p("target"))).toBe("keep");
        expect((await sys.stat(p("target")))?.mode).toBe(0o600);
      });

      test("refuses a dangling symlink with ELOOP and creates nothing", async () => {
        await sys.symlink(p("nowhere"), p("dangling"));
        await expect(sys.writeFile(p("dangling"), "x", 0o644)).rejects.toMatchObject({ code: "ELOOP" });
        expect(await sys.exists(p("nowhere"))).toBe(false);
      });

      test("follows a symlinked parent directory", async () => {
        await sys.mkdir(p("real"), 0o755);
        await sys.symlink("real", p("alias"));
        await sys.writeFile(p("alias/f"), "via link", 0o644);
        expect(await readText(sys, p("real/f"))).toBe("via link");
      });
    });

    describe("chmod and chown", () => {
      test("chmod sets the mode of a file and a directory", async () => {
        await sys.writeFile(p("f"), "x", 0o644);
        await sys.mkdir(p("d"), 0o755);
        await sys.chmod(p("f"), 0o600);
        await sys.chmod(p("d"), 0o700);
        expect((await sys.stat(p("f")))?.mode).toBe(0o600);
        expect((await sys.stat(p("d")))?.mode).toBe(0o700);
      });

      test("chmod refuses a symlink with ELOOP and leaves the target's mode alone", async () => {
        await sys.writeFile(p("target"), "x", 0o600);
        await sys.symlink("target", p("link"));
        await expect(sys.chmod(p("link"), 0o666)).rejects.toMatchObject({ code: "ELOOP" });
        expect((await sys.stat(p("target")))?.mode).toBe(0o600);
      });

      test("chown to the current owner works; a symlink is refused with ELOOP", async () => {
        await sys.writeFile(p("f"), "x", 0o644);
        await sys.chown(p("f"), uid, gid);
        expect(await sys.stat(p("f"))).toMatchObject({ uid, gid });
        await sys.symlink("f", p("link"));
        await expect(sys.chown(p("link"), uid, gid)).rejects.toMatchObject({ code: "ELOOP" });
      });

      test("chmod and chown of a missing path give ENOENT", async () => {
        await expect(sys.chmod(p("none"), 0o600)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(sys.chown(p("none"), uid, gid)).rejects.toMatchObject({ code: "ENOENT" });
      });
    });

    describe("following symlinks", () => {
      test("readFile follows a chain of relative and absolute links", async () => {
        await sys.mkdir(p("d"), 0o755);
        await sys.writeFile(p("d/file"), "end", 0o644);
        await sys.symlink("d/file", p("one"));
        await sys.symlink(p("one"), p("two"));
        await sys.symlink("two", p("three"));
        expect(await readText(sys, p("three"))).toBe("end");
      });

      test("a symlink loop gives ELOOP", async () => {
        await sys.symlink("b", p("a"));
        await sys.symlink("a", p("b"));
        await expect(sys.readFile(p("a"))).rejects.toMatchObject({ code: "ELOOP" });
      });

      test("readdir lists a directory through a symlink, sorted", async () => {
        await sys.mkdir(p("real"), 0o755);
        await sys.writeFile(p("real/b"), "", 0o644);
        await sys.writeFile(p("real/a"), "", 0o644);
        await sys.symlink("real", p("alias"));
        expect(await sys.readdir(p("alias"))).toEqual(["a", "b"]);
      });

      test("stat and exists do not follow the last component; a dangling link exists", async () => {
        await sys.symlink("nowhere", p("l"));
        expect((await sys.stat(p("l")))?.type).toBe("symlink");
        expect(await sys.exists(p("l"))).toBe(true);
        expect(await sys.stat(p("none"))).toBeNull();
        expect(await sys.exists(p("none"))).toBe(false);
        expect(await sys.readlink(p("l"))).toBe("nowhere");
      });

      test("stat and exists follow symlinked parent directories", async () => {
        await sys.mkdir(p("real"), 0o755);
        await sys.writeFile(p("real/f"), "abc", 0o640);
        await sys.symlink("real", p("alias"));
        expect(await sys.stat(p("alias/f"))).toMatchObject({ type: "file", size: 3, mode: 0o640 });
        expect(await sys.exists(p("alias/f"))).toBe(true);
      });

      test("readFile of a directory gives EISDIR, readdir of a file gives ENOTDIR", async () => {
        await sys.mkdir(p("d"), 0o755);
        await sys.writeFile(p("f"), "", 0o644);
        await expect(sys.readFile(p("d"))).rejects.toMatchObject({ code: "EISDIR" });
        await expect(sys.readdir(p("f"))).rejects.toMatchObject({ code: "ENOTDIR" });
      });
    });

    describe("rename", () => {
      test("replaces an existing file atomically", async () => {
        await sys.writeFile(p("old"), "old", 0o644);
        await sys.writeFile(p("new"), "new", 0o600);
        await sys.rename(p("new"), p("old"));
        expect(await readText(sys, p("old"))).toBe("new");
        expect((await sys.stat(p("old")))?.mode).toBe(0o600);
        expect(await sys.exists(p("new"))).toBe(false);
      });

      test("replaces a symlink, not its target", async () => {
        await sys.writeFile(p("t"), "t", 0o644);
        await sys.symlink("t", p("cur"));
        await sys.symlink("u", p("tmp"));
        await sys.rename(p("tmp"), p("cur"));
        expect(await sys.readlink(p("cur"))).toBe("u");
        expect(await readText(sys, p("t"))).toBe("t");
      });

      test("moves a whole tree, and may replace an empty directory", async () => {
        await sys.mkdir(p("x/sub"), 0o755);
        await sys.writeFile(p("x/sub/f"), "one", 0o644);
        await sys.mkdir(p("empty"), 0o755);
        await sys.rename(p("x"), p("empty"));
        expect(await readText(sys, p("empty/sub/f"))).toBe("one");
        expect(await sys.exists(p("x"))).toBe(false);
      });

      test("a directory over a non-empty directory gives ENOTEMPTY", async () => {
        await sys.mkdir(p("a"), 0o755);
        await sys.mkdir(p("b"), 0o755);
        await sys.writeFile(p("b/f"), "", 0o644);
        await expect(sys.rename(p("a"), p("b"))).rejects.toMatchObject({ code: "ENOTEMPTY" });
      });

      test("a file over a directory gives EISDIR", async () => {
        await sys.writeFile(p("f"), "", 0o644);
        await sys.mkdir(p("d"), 0o755);
        await expect(sys.rename(p("f"), p("d"))).rejects.toMatchObject({ code: "EISDIR" });
      });

      test("a directory over a file gives ENOTDIR", async () => {
        await sys.mkdir(p("d"), 0o755);
        await sys.writeFile(p("f"), "", 0o644);
        await expect(sys.rename(p("d"), p("f"))).rejects.toMatchObject({ code: "ENOTDIR" });
      });

      test("a directory into its own subtree gives EINVAL", async () => {
        await sys.mkdir(p("d/inner"), 0o755);
        await expect(sys.rename(p("d"), p("d/inner/moved"))).rejects.toMatchObject({ code: "EINVAL" });
        expect((await sys.stat(p("d/inner")))?.type).toBe("dir");
      });

      test("a missing source gives ENOENT", async () => {
        await expect(sys.rename(p("none"), p("x"))).rejects.toMatchObject({ code: "ENOENT" });
      });
    });

    describe("rm", () => {
      test("removes an empty directory without `recursive`", async () => {
        await sys.mkdir(p("empty"), 0o755);
        await sys.rm(p("empty"));
        expect(await sys.exists(p("empty"))).toBe(false);
      });

      test("a non-empty directory without `recursive` gives ENOTEMPTY and keeps everything", async () => {
        await sys.mkdir(p("d/sub"), 0o755);
        await sys.writeFile(p("d/sub/f"), "x", 0o644);
        await expect(sys.rm(p("d"))).rejects.toMatchObject({ code: "ENOTEMPTY" });
        expect(await readText(sys, p("d/sub/f"))).toBe("x");
      });

      test("`recursive` removes a tree; a missing path is fine", async () => {
        await sys.mkdir(p("d/sub"), 0o755);
        await sys.writeFile(p("d/sub/f"), "x", 0o644);
        await sys.rm(p("d"), { recursive: true });
        expect(await sys.exists(p("d"))).toBe(false);
        await sys.rm(p("never-existed"));
        await sys.rm(p("never-existed"), { recursive: true });
      });

      test("a file and a symlink go; a link's target stays, even with `recursive`", async () => {
        await sys.mkdir(p("target"), 0o755);
        await sys.writeFile(p("target/keep"), "k", 0o644);
        await sys.symlink("target", p("link"));
        await sys.rm(p("link"), { recursive: true });
        expect(await sys.exists(p("link"))).toBe(false);
        expect(await readText(sys, p("target/keep"))).toBe("k");
        await sys.rm(p("target/keep"));
        expect(await sys.exists(p("target/keep"))).toBe(false);
      });
    });

    describe("mkdir", () => {
      test("every component it creates gets exactly `mode`, even under umask 077", async () => {
        await withUmask(0o077, async () => {
          await sys.mkdir(p("a/b/c"), 0o751);
          for (const d of ["a", "a/b", "a/b/c"]) expect((await sys.stat(p(d)))?.mode).toBe(0o751);
        });
      });

      test("leaves an existing directory's mode alone", async () => {
        await sys.mkdir(p("a"), 0o700);
        await sys.mkdir(p("a/b"), 0o755);
        expect((await sys.stat(p("a")))?.mode).toBe(0o700);
        await sys.mkdir(p("a"), 0o755);
        expect((await sys.stat(p("a")))?.mode).toBe(0o700);
      });

      test("a symlink to a directory counts as existing, and parents follow symlinks", async () => {
        await sys.mkdir(p("real"), 0o755);
        await sys.symlink("real", p("alias"));
        await sys.mkdir(p("alias"), 0o700);
        expect((await sys.stat(p("alias")))?.type).toBe("symlink");
        await sys.mkdir(p("alias/new"), 0o700);
        expect((await sys.stat(p("real/new")))?.mode).toBe(0o700);
      });

      test("a file in the way gives EEXIST at the end and ENOTDIR in the middle", async () => {
        await sys.writeFile(p("f"), "", 0o644);
        await expect(sys.mkdir(p("f"), 0o755)).rejects.toMatchObject({ code: "EEXIST" });
        await expect(sys.mkdir(p("f/x"), 0o755)).rejects.toMatchObject({ code: "ENOTDIR" });
      });

      test("a symlink to a file in the way gives EEXIST", async () => {
        await sys.writeFile(p("f"), "", 0o644);
        await sys.symlink("f", p("lf"));
        await expect(sys.mkdir(p("lf"), 0o755)).rejects.toMatchObject({ code: "EEXIST" });
      });
    });

    describe("writeFile exclusive and fsyncDir", () => {
      test("exclusive creates a new file with exactly `mode`", async () => {
        await withUmask(0o077, async () => {
          await sys.writeFile(p("n"), "new", 0o640, { exclusive: true });
          expect((await sys.stat(p("n")))?.mode).toBe(0o640);
          expect(await readText(sys, p("n"))).toBe("new");
        });
      });

      test("exclusive refuses an existing file, and a symlink even when dangling, with EEXIST", async () => {
        await sys.writeFile(p("f"), "keep", 0o644);
        await sys.symlink(p("nowhere"), p("l"));
        await expect(sys.writeFile(p("f"), "x", 0o644, { exclusive: true })).rejects.toMatchObject({ code: "EEXIST" });
        await expect(sys.writeFile(p("l"), "x", 0o644, { exclusive: true })).rejects.toMatchObject({ code: "EEXIST" });
        expect(await readText(sys, p("f"))).toBe("keep");
        expect(await sys.exists(p("nowhere"))).toBe(false);
      });

      test("fsyncDir accepts a directory and refuses a file or a missing path", async () => {
        await sys.mkdir(p("d"), 0o755);
        await sys.writeFile(p("f"), "", 0o644);
        await sys.fsyncDir(p("d"));
        await expect(sys.fsyncDir(p("f"))).rejects.toMatchObject({ code: "ENOTDIR" });
        await expect(sys.fsyncDir(p("none"))).rejects.toMatchObject({ code: "ENOENT" });
      });
    });

    describe("readFileNoFollow", () => {
      test("reads a regular file up to and including maxBytes", async () => {
        await sys.writeFile(p("f"), "12345", 0o600);
        expect(new TextDecoder().decode(await sys.readFileNoFollow(p("f"), { maxBytes: 5 }))).toBe("12345");
      });

      test("a file over maxBytes gives EFBIG", async () => {
        await sys.writeFile(p("f"), "123456", 0o600);
        await expect(sys.readFileNoFollow(p("f"), { maxBytes: 5 })).rejects.toMatchObject({ code: "EFBIG" });
      });

      test("a symlink gives ELOOP, a directory EISDIR, a missing path ENOENT", async () => {
        await sys.writeFile(p("f"), "secret", 0o600);
        await sys.symlink("f", p("l"));
        await sys.mkdir(p("d"), 0o755);
        await expect(sys.readFileNoFollow(p("l"), { maxBytes: 100 })).rejects.toMatchObject({ code: "ELOOP" });
        await expect(sys.readFileNoFollow(p("d"), { maxBytes: 100 })).rejects.toMatchObject({ code: "EISDIR" });
        await expect(sys.readFileNoFollow(p("none"), { maxBytes: 100 })).rejects.toMatchObject({ code: "ENOENT" });
      });

      test("follows symlinked parent directories", async () => {
        await sys.mkdir(p("real"), 0o755);
        await sys.writeFile(p("real/f"), "ok", 0o644);
        await sys.symlink("real", p("alias"));
        expect(new TextDecoder().decode(await sys.readFileNoFollow(p("alias/f"), { maxBytes: 10 }))).toBe("ok");
      });
    });

    describe("createFile", () => {
      test("streams chunks into a new file with exactly `mode` under umask 077", async () => {
        await withUmask(0o077, async () => {
          const w = await sys.createFile(p("f"), 0o755);
          await w.write(new TextEncoder().encode("ab"));
          await w.write(new Uint8Array(70_000).fill(0x63));
          await w.close();
          expect(await sys.stat(p("f"))).toMatchObject({ type: "file", size: 70_002, mode: 0o755 });
          expect((await readText(sys, p("f"))).slice(0, 3)).toBe("abc");
        });
      });

      test("anything already there, a symlink included, is EEXIST and left alone", async () => {
        await sys.writeFile(p("target"), "keep", 0o644);
        await sys.writeFile(p("f"), "old", 0o644);
        await sys.symlink(p("target"), p("l"));
        await sys.symlink(p("missing"), p("dangling"));
        for (const name of ["f", "l", "dangling"]) await expect(sys.createFile(p(name), 0o600)).rejects.toMatchObject({ code: "EEXIST" });
        expect(await readText(sys, p("target"))).toBe("keep");
        expect(await readText(sys, p("f"))).toBe("old");
        expect(await sys.exists(p("missing"))).toBe(false);
      });

      test("abort removes the file", async () => {
        const w = await sys.createFile(p("f"), 0o600);
        await w.write(new Uint8Array([1, 2, 3]));
        await w.abort();
        expect(await sys.exists(p("f"))).toBe(false);
      });
    });

    describe("copyFileNoFollow", () => {
      test("copies bytes to a new file with exactly `mode` and returns the size", async () => {
        await withUmask(0o077, async () => {
          const data = new Uint8Array(200_000).map((_, i) => i % 251);
          await sys.writeFile(p("src"), data, 0o755);
          expect(await sys.copyFileNoFollow(p("src"), p("dst"), 0o644)).toBe(200_000);
          expect((await sys.stat(p("dst")))?.mode).toBe(0o644);
          expect(await sys.readFile(p("dst"))).toEqual(data);
        });
      });

      test("a symlink source gives ELOOP and creates nothing", async () => {
        await sys.writeFile(p("secret"), "s", 0o600);
        await sys.symlink("secret", p("l"));
        await expect(sys.copyFileNoFollow(p("l"), p("dst"), 0o644)).rejects.toMatchObject({ code: "ELOOP" });
        expect(await sys.exists(p("dst"))).toBe(false);
      });

      test("a directory source gives EISDIR, a missing one ENOENT", async () => {
        await sys.mkdir(p("d"), 0o755);
        await expect(sys.copyFileNoFollow(p("d"), p("dst"), 0o644)).rejects.toMatchObject({ code: "EISDIR" });
        await expect(sys.copyFileNoFollow(p("none"), p("dst"), 0o644)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await sys.exists(p("dst"))).toBe(false);
      });

      test("maxBytes: a source over the cap gives EFBIG and creates nothing; at the cap it copies", async () => {
        await sys.writeFile(p("src"), "12345", 0o644);
        await expect(sys.copyFileNoFollow(p("src"), p("dst"), 0o644, { maxBytes: 4 })).rejects.toMatchObject({ code: "EFBIG" });
        expect(await sys.exists(p("dst"))).toBe(false);
        expect(await sys.copyFileNoFollow(p("src"), p("dst"), 0o644, { maxBytes: 5 })).toBe(5);
      });

      test("an existing destination, file or symlink, gives EEXIST and is left alone", async () => {
        await sys.writeFile(p("src"), "new", 0o644);
        await sys.writeFile(p("dst"), "old", 0o600);
        await sys.symlink(p("victim"), p("ldst"));
        await expect(sys.copyFileNoFollow(p("src"), p("dst"), 0o644)).rejects.toMatchObject({ code: "EEXIST" });
        await expect(sys.copyFileNoFollow(p("src"), p("ldst"), 0o644)).rejects.toMatchObject({ code: "EEXIST" });
        expect(await readText(sys, p("dst"))).toBe("old");
        expect(await sys.exists(p("victim"))).toBe(false);
      });
    });

    describe("copyFileNoFollow `owner` (the hard-link guard)", () => {
      // No chown is needed: the test owns every file it makes, so a different `owner` stands in
      // for a site owner who is not the file's owner (as with a hard link to /etc/shadow).
      const ids = async (rel: string) => {
        const me = (await sys.stat(p(rel)))!.uid;
        return { me, other: me === 65534 ? 65533 : 65534 };
      };

      test("a hard-linked file owned by someone other than `owner` is refused with EPERM and nothing is created", async () => {
        await sys.writeFile(p("victim"), "secret", 0o644);
        await sys.link(p("victim"), p("src"));
        const { other } = await ids("src");
        await expect(sys.copyFileNoFollow(p("src"), p("dst"), 0o644, { owner: other })).rejects.toMatchObject({ code: "EPERM" });
        expect(await sys.exists(p("dst"))).toBe(false);
      });

      test("a hard-linked file owned by `owner` is copied", async () => {
        await sys.writeFile(p("a"), "mine", 0o644);
        await sys.link(p("a"), p("src"));
        const { me } = await ids("src");
        expect(await sys.copyFileNoFollow(p("src"), p("dst"), 0o644, { owner: me })).toBe(4);
      });

      test("a file others cannot read, owned by someone other than `owner`, is refused with EPERM", async () => {
        await sys.writeFile(p("src"), "private", 0o640);
        const { me, other } = await ids("src");
        await expect(sys.copyFileNoFollow(p("src"), p("dst"), 0o644, { owner: other })).rejects.toMatchObject({ code: "EPERM" });
        expect(await sys.exists(p("dst"))).toBe(false);
        // Its own owner may publish it (the scan warns about private files separately).
        expect(await sys.copyFileNoFollow(p("src"), p("dst"), 0o644, { owner: me })).toBe(7);
      });

      test("a normal file (one link, readable by everyone) is copied whoever owns it", async () => {
        await sys.writeFile(p("src"), "public", 0o644);
        const { other } = await ids("src");
        expect(await sys.copyFileNoFollow(p("src"), p("dst"), 0o644, { owner: other })).toBe(6);
      });
    });

    describe("link", () => {
      test("adds a second name for the same file; the original can then go", async () => {
        await sys.writeFile(p("a"), "data", 0o600);
        await sys.link(p("a"), p("b"));
        await sys.rm(p("a"));
        expect(await readText(sys, p("b"))).toBe("data");
        expect((await sys.stat(p("b")))?.mode).toBe(0o600);
      });
      test("never overwrites: an existing file or a dangling symlink gives EEXIST and is left alone", async () => {
        await sys.writeFile(p("a"), "new", 0o600);
        await sys.writeFile(p("old"), "old", 0o600);
        await sys.symlink(p("victim"), p("dangling"));
        await expect(sys.link(p("a"), p("old"))).rejects.toMatchObject({ code: "EEXIST" });
        await expect(sys.link(p("a"), p("dangling"))).rejects.toMatchObject({ code: "EEXIST" });
        expect(await readText(sys, p("old"))).toBe("old");
        expect(await sys.exists(p("victim"))).toBe(false);
      });
      test("a missing source gives ENOENT", async () => {
        await expect(sys.link(p("nope"), p("b"))).rejects.toMatchObject({ code: "ENOENT" });
      });
    });

    describe("realpath and `within` (publish reads)", () => {
      /** src/sub/f and src/a/b/c/deep inside, outside/f with the same name outside. */
      async function tree(): Promise<string> {
        await sys.mkdir(p("src/sub"), 0o755);
        await sys.mkdir(p("src/a/b/c"), 0o755);
        await sys.writeFile(p("src/sub/f"), "inside", 0o644);
        await sys.writeFile(p("src/a/b/c/deep"), "deep", 0o644);
        await sys.mkdir(p("outside"), 0o700);
        await sys.writeFile(p("outside/f"), "secret", 0o600);
        return sys.realpath(p("src"));
      }
      const text = (b: Uint8Array) => new TextDecoder().decode(b);

      test("realpath resolves links in every component; a missing path gives ENOENT", async () => {
        const root = await tree();
        await sys.symlink("src", p("alias"));
        await sys.symlink("../src/sub/f", p("outside/lf"));
        expect(await sys.realpath(p("alias/sub"))).toBe(join(root, "sub"));
        expect(await sys.realpath(p("outside/lf"))).toBe(join(root, "sub/f"));
        await expect(sys.realpath(p("none"))).rejects.toMatchObject({ code: "ENOENT" });
      });

      test("nested files inside `within` read and copy normally", async () => {
        const root = await tree();
        expect(text(await sys.readFileNoFollow(join(root, "sub/f"), { maxBytes: 100, within: root }))).toBe("inside");
        expect(text(await sys.readFileNoFollow(join(root, "a/b/c/deep"), { maxBytes: 100, within: root }))).toBe("deep");
        expect(await sys.copyFileNoFollow(join(root, "a/b/c/deep"), p("copy"), 0o644, { within: root })).toBe(4);
      });

      for (const [kind, target] of [["absolute", "outside"], ["relative", "../outside"]] as const) {
        test(`a parent swapped for an ${kind} symlink to an outside folder gives EXDEV`, async () => {
          const root = await tree();
          const file = join(root, "sub/f"); // as the walk listed it
          await sys.rename(join(root, "sub"), join(root, "sub-old"));
          await sys.symlink(kind === "absolute" ? p(target) : target, join(root, "sub"));
          await expect(sys.readFileNoFollow(file, { maxBytes: 100, within: root })).rejects.toMatchObject({ code: "EXDEV" });
          await expect(sys.copyFileNoFollow(file, p("copy"), 0o644, { within: root })).rejects.toMatchObject({ code: "EXDEV" });
          expect(await sys.exists(p("copy"))).toBe(false);
          expect(text(await sys.readFileNoFollow(file, { maxBytes: 100 }))).toBe("secret"); // what `within` prevents
        });
      }

      test("a path that is not under `within` gives EXDEV", async () => {
        const root = await tree();
        await expect(sys.readFileNoFollow(p("outside/f"), { maxBytes: 100, within: root })).rejects.toMatchObject({ code: "EXDEV" });
        await expect(sys.readFileNoFollow(join(root, "../outside/f"), { maxBytes: 100, within: root })).rejects.toMatchObject({ code: "EXDEV" });
      });
    });

    describe("withLock", () => {
      test("runs fn, returns its value, and removes the lock even when fn throws", async () => {
        expect(await sys.withLock(p("lock"), async () => (await sys.exists(p("lock"))) && "held")).toBe("held");
        expect(await sys.exists(p("lock"))).toBe(false);
        await expect(sys.withLock(p("lock"), async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
        expect(await sys.exists(p("lock"))).toBe(false);
      });

      test("a concurrent attempt waits for the holder", async () => {
        const order: string[] = [];
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const first = sys.withLock(p("lock"), async () => {
          order.push("first in");
          await gate;
          order.push("first out");
        });
        await Bun.sleep(20);
        const second = sys.withLock(p("lock"), async () => void order.push("second in"));
        await Bun.sleep(150);
        expect(order).toEqual(["first in"]);
        release();
        await Promise.all([first, second]);
        expect(order).toEqual(["first in", "first out", "second in"]);
      });

      test("a nested attempt on the same lock fails with EBUSY after its timeout", async () => {
        const started = Date.now();
        const err = await sys
          .withLock(p("lock"), () => sys.withLock(p("lock"), async () => "inner", { timeoutMs: 200 }))
          .catch((e) => e);
        expect(err).toMatchObject({ code: "EBUSY" });
        expect(Date.now() - started).toBeLessThan(2000);
        expect(await sys.exists(p("lock"))).toBe(false);
      });

      test("a lock held by a live process is respected", async () => {
        await sys.writeFile(p("lock"), `${process.pid}\n`, 0o600);
        await expect(sys.withLock(p("lock"), async () => "x", { timeoutMs: 150 })).rejects.toMatchObject({ code: "EBUSY" });
        expect(await readText(sys, p("lock"))).toBe(`${process.pid}\n`);
      });

      test("a missing parent directory gives ENOENT", async () => {
        await expect(sys.withLock(p("none/lock"), async () => "x")).rejects.toMatchObject({ code: "ENOENT" });
      });
    });

    describe("symlink", () => {
      test("an existing path gives EEXIST", async () => {
        await sys.writeFile(p("f"), "", 0o644);
        await expect(sys.symlink("x", p("f"))).rejects.toMatchObject({ code: "EEXIST" });
      });
      test("readlink of a non-link gives EINVAL", async () => {
        await sys.writeFile(p("f"), "", 0o644);
        await expect(sys.readlink(p("f"))).rejects.toMatchObject({ code: "EINVAL" });
      });
    });
  });
}
