import { describe, expect, test } from "bun:test";
import { asSourceChanged, dotAncestor, SourceChangedError, symlinkTargetAllowed, walkSource, walkTree, WalkError } from "../src/site/walk";
import { FakeSys } from "./helpers/fake-sys";

const tree = () =>
  new FakeSys()
    .seedFile("/s/index.html", "<p>hi</p>")
    .seedFile("/s/img/a.png", new Uint8Array(10))
    .seedLink("/s/img/b.png", "a.png")
    .seedDir("/s/empty");

describe("walkTree", () => {
  test("lists every entry with relative paths, sorted depth-first", async () => {
    expect(await walkTree(tree(), "/s")).toEqual([
      { rel: "empty", kind: "dir", size: 0 },
      { rel: "img", kind: "dir", size: 0 },
      { rel: "img/a.png", kind: "file", size: 10 },
      { rel: "img/b.png", kind: "symlink", size: 5, target: "a.png" },
      { rel: "index.html", kind: "file", size: 9 },
    ]);
  });

  test("the root must be a real directory", async () => {
    await expect(walkTree(new FakeSys(), "/none")).rejects.toThrow(/not a folder/);
    await expect(walkTree(new FakeSys().seedFile("/f", "x"), "/f")).rejects.toThrow(/not a folder/);
    await expect(walkTree(new FakeSys().seedDir("/real").seedLink("/l", "/real"), "/l")).rejects.toThrow(/not a folder/);
  });

  test("stops at the file-count limit", async () => {
    await expect(walkTree(tree(), "/s", { maxFiles: 3, maxBytes: 1e9, maxDepth: 10 })).rejects.toThrow(/more than 3 entries/);
  });

  test("stops at the size limit", async () => {
    await expect(walkTree(tree(), "/s", { maxFiles: 100, maxBytes: 15, maxDepth: 10 })).rejects.toThrow(/larger than 15 bytes/);
  });

  test("stops at the depth limit", async () => {
    const sys = new FakeSys().seedFile("/s/a/b/c/d.txt", "x");
    await expect(walkTree(sys, "/s", { maxFiles: 100, maxBytes: 100, maxDepth: 2 })).rejects.toThrow(WalkError);
  });
});

describe("dot entries", () => {
  test("a dot folder is listed but not entered, and dot files do not count toward the size limit", async () => {
    const sys = new FakeSys().seedFile("/s/index.html", "x").seedFile("/s/.env", new Uint8Array(100)).seedFile("/s/a/.cache/big", "y");
    for (let i = 0; i < 30; i++) sys.seedFile(`/s/.git/objects/${i}`, "z");
    expect(await walkTree(sys, "/s", { maxFiles: 10, maxBytes: 10, maxDepth: 10 })).toEqual([
      { rel: ".env", kind: "file", size: 100 },
      { rel: ".git", kind: "dir", size: 0 },
      { rel: "a", kind: "dir", size: 0 },
      { rel: "a/.cache", kind: "dir", size: 0 },
      { rel: "index.html", kind: "file", size: 1 },
    ]);
  });
  test("dotAncestor is the shortest prefix whose last segment starts with a dot", () => {
    expect(dotAncestor("a/.b/c/.d")).toBe("a/.b");
    expect(dotAncestor(".env")).toBe(".env");
    expect(dotAncestor("a/b.c")).toBeNull();
  });
});

describe("walkSource", () => {
  test("resolves the folder once with realpath and walks the resolved path", async () => {
    const sys = new FakeSys().seedFile("/home/me/real/index.html", "x").seedLink("/home/me/site", "real");
    expect(await walkSource(sys, "/home/me/site")).toEqual({
      root: "/home/me/real",
      entries: [{ rel: "index.html", kind: "file", size: 1 }],
    });
  });
  test("a missing path or a file is not a folder", async () => {
    await expect(walkSource(new FakeSys(), "/none")).rejects.toThrow("/none is not a folder");
    await expect(walkSource(new FakeSys().seedFile("/f", "x"), "/f")).rejects.toThrow("/f is not a folder");
  });
});

describe("asSourceChanged", () => {
  test("ELOOP, EXDEV, EFBIG and a vanished or swapped file mean the folder changed: nothing was published", () => {
    for (const code of ["ELOOP", "EXDEV", "EFBIG", "ENOENT", "ENOTDIR", "EISDIR", "EINVAL"]) {
      const e = asSourceChanged(Object.assign(new Error(code), { code }), "img/a.png");
      expect(e).toBeInstanceOf(SourceChangedError);
      expect(e).toBeInstanceOf(WalkError);
      expect((e as SourceChangedError).code).toBe(code);
      expect(e.message).toBe(
        "img/a.png changed while anyone-host was reading the folder, or is not safe to read. Nothing was published; try again.",
      );
    }
  });
  test("other errors are returned unchanged", () => {
    const eio = Object.assign(new Error("EIO"), { code: "EIO" });
    expect(asSourceChanged(eio, "a")).toBe(eio);
  });
});

describe("symlinkTargetAllowed", () => {
  // No ".." segment and no absolute target: resolution can only move downward, so it stays inside.
  const chain = `${"abcdefghijklm".split("").join("/")}`; // a/b/.../m
  const cases: [string, boolean][] = [
    ["a.png", true],
    ["sub/a.png", true],
    [".", true],
    ["./x", true],
    ["../index.html", false], // img/x -> ../a.png style: now refused
    ["../x", false],
    ["../../x", false],
    ["./e/../../..", false],
    ["..", false], // sub/d -> ..
    ["sub/d/../..", false], // e -> sub/d/../..
    ["../../../../../../../../../../../../..", false], // the chain's last link, lexically "."
    [`${chain}/../../../../../../../../../../../../../../etc/passwd`, false], // x -> chain/../../../etc/passwd
    ["a/..b/c", true], // "..b" is a name, not ".."
    ["/etc/passwd", false],
    ["", false],
  ];
  for (const [target, ok] of cases) {
    test(`${JSON.stringify(target)} is ${ok ? "allowed" : "refused"}`, () => {
      expect(symlinkTargetAllowed(target)).toBe(ok);
    });
  }
});
