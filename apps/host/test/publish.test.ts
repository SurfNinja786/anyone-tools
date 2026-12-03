import { describe, expect, test } from "bun:test";
import { PATHS, PUBLISH_LOCK } from "../src/paths";
import { KEEP_RELEASES, publishSite, PublishError, releaseId } from "../src/site/publish";
import { SourceChangedError, walkSource } from "../src/site/walk";
import { FakeSys } from "./helpers/fake-sys";

const T0 = Date.UTC(2026, 10, 28, 10, 15, 0);

function src(sys = new FakeSys({ now: T0 })): FakeSys {
  return sys
    .seedFile("/home/me/site/index.html", "<p>v1</p>", 0o600)
    .seedFile("/home/me/site/img/a.png", "png", 0o755)
    .seedLink("/home/me/site/img/same.png", "a.png");
}

describe("releaseId", () => {
  test("UTC timestamp, sortable", () => {
    expect(releaseId(T0)).toBe("20261128T101500Z");
  });
});

describe("publishSite", () => {
  test("copies into releases/<id> with files 0644 and folders 0755, then points current at it", async () => {
    const sys = src();
    const r = await publishSite(sys, "/home/me/site", { now: T0 });
    expect(r).toEqual({ id: "20261128T101500Z", files: 2, bytes: 12, hasIndex: true, pruned: [] });
    const rel = `${PATHS.releasesDir}/20261128T101500Z`;
    expect(sys.text(`${rel}/index.html`)).toBe("<p>v1</p>");
    expect((await sys.stat(`${rel}/index.html`))?.mode).toBe(0o644);
    expect((await sys.stat(`${rel}/img/a.png`))?.mode).toBe(0o644); // executable bit dropped
    expect((await sys.stat(`${rel}/img`))?.mode).toBe(0o755);
    expect(await sys.readlink(`${rel}/img/same.png`)).toBe("a.png");
    expect(await sys.readlink(PATHS.currentLink)).toBe("releases/20261128T101500Z");
    expect(await sys.readdir(PATHS.webRoot)).toEqual(["current", "releases"]); // no temp link left
    expect(sys.syncedDirs).toEqual([PATHS.releasesDir, PATHS.webRoot]); // after the rename, after the swap
  });

  test("keeps only the last 3 releases", async () => {
    const sys = src();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await publishSite(sys, "/home/me/site", { now: T0 + i * 1000 })).id);
    expect(KEEP_RELEASES).toBe(3);
    expect(await sys.readdir(PATHS.releasesDir)).toEqual(ids.slice(2));
    expect(await sys.readlink(PATHS.currentLink)).toBe(`releases/${ids[4]}`);
  });

  test("two publishes in the same second get distinct ids", async () => {
    const sys = src();
    const a = await publishSite(sys, "/home/me/site", { now: T0 });
    const b = await publishSite(sys, "/home/me/site", { now: T0 });
    expect([a.id, b.id]).toEqual(["20261128T101500Z", "20261128T101500Z-001"]);
  });

  test("12 publishes in the same second: zero-padded ids sort right, and pruning keeps the 3 newest", async () => {
    const sys = src();
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await publishSite(sys, "/home/me/site", { now: T0 })).id);
    expect(ids[11]).toBe("20261128T101500Z-011");
    expect(await sys.readdir(PATHS.releasesDir)).toEqual(["20261128T101500Z-009", "20261128T101500Z-010", "20261128T101500Z-011"]);
    expect(await sys.readlink(PATHS.currentLink)).toBe("releases/20261128T101500Z-011");
  });

  test("a clock that went backwards still gives an id that sorts after the newest release", async () => {
    const sys = src();
    await publishSite(sys, "/home/me/site", { now: T0 + 10_000 }); // 20261128T101510Z
    const r = await publishSite(sys, "/home/me/site", { now: T0 });
    expect(r.id).toBe("20261128T101510Z-001");
    for (let i = 1; i <= 3; i++) await publishSite(sys, "/home/me/site", { now: T0 + i });
    expect(await sys.readdir(PATHS.releasesDir)).toEqual(["20261128T101510Z-002", "20261128T101510Z-003", "20261128T101510Z-004"]);
    expect(await sys.readlink(PATHS.currentLink)).toBe("releases/20261128T101510Z-004");
  });

  test("refuses a symlink whose target uses .. or starts with /, and changes nothing", async () => {
    const sys = src().seedLink("/home/me/site/secret", "../../../etc/shadow");
    const before = sys.paths();
    await expect(publishSite(sys, "/home/me/site", { now: T0 })).rejects.toThrow(
      "refusing to publish: links may not contain .. or start with /; copy the file instead: secret -> ../../../etc/shadow",
    );
    expect(sys.paths()).toEqual(before);
  });

  test("refuses a chain of relative links that escapes the folder, and links that use .. at all", async () => {
    const chain = "abcdefghijklm".split("").join("/");
    const sys = src()
      .seedLink(`/home/me/site/${chain}`, Array(12).fill("..").join("/"))
      .seedLink("/home/me/site/x", `${chain}/../../../../../../../../../../../../../../etc/passwd`);
    await expect(publishSite(sys, "/home/me/site", { now: T0 })).rejects.toThrow(PublishError);
    for (const [link, target] of [["sub/d", ".."], ["e", "sub/d/../.."], ["img/x", "../a.png"], ["abs", "/srv/a.png"]]) {
      const one = src().seedLink(`/home/me/site/${link}`, target!);
      const before = one.paths();
      await expect(publishSite(one, "/home/me/site", { now: T0 })).rejects.toThrow(`${link} -> ${target}`);
      expect(one.paths()).toEqual(before);
    }
    expect(await sys.exists(PATHS.webRoot)).toBe(false);
  });

  test("refuses to replace a real folder at current", async () => {
    const sys = src().seedDir(PATHS.currentLink);
    await expect(publishSite(sys, "/home/me/site", { now: T0 })).rejects.toThrow(PublishError);
  });

  test("reports a missing index.html", async () => {
    const sys = new FakeSys().seedFile("/s/page.html", "x");
    expect((await publishSite(sys, "/s", { now: T0 })).hasIndex).toBe(false);
  });

  test("removes leftover staging folders and temp links from an interrupted run", async () => {
    const sys = src()
      .seedFile(`${PATHS.releasesDir}/.staging-20200101T000000Z/x`, "old")
      .seedLink(`${PATHS.webRoot}/.current-20200101T000000Z.tmp`, "releases/20200101T000000Z")
      .seedFile(`${PATHS.webRoot}/.keep-me`, "not ours");
    await publishSite(sys, "/home/me/site", { now: T0 });
    expect(await sys.readdir(PATHS.releasesDir)).toEqual(["20261128T101500Z"]);
    expect(await sys.readdir(PATHS.webRoot)).toEqual([".keep-me", "current", "releases"]);
  });

  test("a copy failure removes the staging folder and leaves current alone", async () => {
    const sys = src();
    await publishSite(sys, "/home/me/site", { now: T0 });
    sys.seedFile("/home/me/site/img/broken.png", "x");
    const realCopy = sys.copyFileNoFollow.bind(sys);
    sys.copyFileNoFollow = async (src: string, dst: string, mode: number, opts?: { within?: string }) => {
      if (src.endsWith("broken.png")) throw Object.assign(new Error("EIO: broken.png"), { code: "EIO" });
      return realCopy(src, dst, mode, opts);
    };
    await expect(publishSite(sys, "/home/me/site", { now: T0 + 1000 })).rejects.toThrow(/EIO/);
    expect(await sys.readdir(PATHS.releasesDir)).toEqual(["20261128T101500Z"]);
    expect(await sys.readlink(PATHS.currentLink)).toBe("releases/20261128T101500Z");
  });

  test("a parent folder swapped for a symlink after the walk fails with EXDEV and leaves every release alone", async () => {
    const sys = src().seedFile("/home/me/outside/a.png", "not yours");
    await publishSite(sys, "/home/me/site", { now: T0 });
    const releasesBefore = sys.paths().filter((p) => p.startsWith(PATHS.releasesDir));
    const tree = await walkSource(sys, "/home/me/site");
    await sys.rename("/home/me/site/img", "/home/me/img-away");
    await sys.symlink("/home/me/outside", "/home/me/site/img");
    const err = await publishSite(sys, "/home/me/site", { now: T0 + 1000, tree }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceChangedError);
    expect(err).toMatchObject({ code: "EXDEV" });
    expect((err as Error).message).toContain("img/a.png changed while anyone-host was reading the folder");
    expect(sys.paths().filter((p) => p.startsWith(PATHS.releasesDir))).toEqual(releasesBefore); // no staging folder left
    expect(sys.text(`${PATHS.releasesDir}/20261128T101500Z/img/a.png`)).toBe("png");
    expect(await sys.readlink(PATHS.currentLink)).toBe("releases/20261128T101500Z");
    expect(await sys.exists(PUBLISH_LOCK)).toBe(false);
  });

  test("a hard link to a file the site owner does not own is refused, even where fs.protected_hardlinks=0", async () => {
    const sys = src().seedFile("/etc/shadow", "root:secret", 0o640);
    for (const p of ["/home/me/site", "/home/me/site/index.html", "/home/me/site/img", "/home/me/site/img/a.png"]) await sys.chown(p, 1000, 1000);
    // After the scan, the user who owns the site folder hard-links /etc/shadow over a file.
    await sys.link("/etc/shadow", "/home/me/site/notes.txt");
    const copied: (number | undefined)[] = [];
    const realCopy = sys.copyFileNoFollow.bind(sys);
    sys.copyFileNoFollow = async (s: string, d: string, m: number, o?: { within?: string; maxBytes?: number; owner?: number }) => {
      copied.push(o?.owner);
      return realCopy(s, d, m, o);
    };
    const err = await publishSite(sys, "/home/me/site", { now: T0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect((err as Error).message).toBe(
      "notes.txt is a hard link to a file owned by another user, or is not readable by everyone; anyone-host will not publish it",
    );
    expect(copied.every((o) => o === 1000)).toBe(true); // the site folder's owner
    expect(await sys.readdir(PATHS.releasesDir)).toEqual([]); // no staging folder left
    expect(await sys.exists(PATHS.currentLink)).toBe(false);
  });

  test("hard links between the site owner's own files publish normally", async () => {
    const sys = src();
    for (const p of ["/home/me/site", "/home/me/site/index.html", "/home/me/site/img", "/home/me/site/img/a.png"]) await sys.chown(p, 1000, 1000);
    await sys.link("/home/me/site/index.html", "/home/me/site/copy.html");
    const r = await publishSite(sys, "/home/me/site", { now: T0 });
    expect(r.files).toBe(3);
  });

  test("a file that shrank since the walk is refused", async () => {
    const sys = src();
    const tree = await walkSource(sys, "/home/me/site");
    sys.seedFile("/home/me/site/index.html", "<p>");
    await expect(publishSite(sys, "/home/me/site", { now: T0, tree })).rejects.toMatchObject({ code: "ECHANGED" });
    expect(await sys.readdir(PATHS.releasesDir)).toEqual([]);
  });

  test("a file that grows past its walked size during the copy is cut off (EFBIG): no staging left, live site untouched", async () => {
    const sys = src();
    await publishSite(sys, "/home/me/site", { now: T0 });
    const tree = await walkSource(sys, "/home/me/site");
    const caps: (number | undefined)[] = [];
    const realCopy = sys.copyFileNoFollow.bind(sys);
    sys.copyFileNoFollow = async (s: string, d: string, m: number, o?: { within?: string; maxBytes?: number }) => {
      caps.push(o?.maxBytes);
      if (s.endsWith("index.html")) sys.seedFile(s, "<p>v1</p> and a lot more"); // grows after the walk
      return realCopy(s, d, m, o);
    };
    const err = await publishSite(sys, "/home/me/site", { now: T0 + 1000, tree }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceChangedError);
    expect(err).toMatchObject({ code: "EFBIG" });
    expect(caps).toEqual([3, 9]); // each file's walked size
    expect(await sys.readdir(PATHS.releasesDir)).toEqual(["20261128T101500Z"]);
    expect(await sys.readlink(PATHS.currentLink)).toBe("releases/20261128T101500Z");
    expect(sys.text(`${PATHS.releasesDir}/20261128T101500Z/index.html`)).toBe("<p>v1</p>");
  });

  test("holds PUBLISH_LOCK during the copy and releases it after, on success and on failure", async () => {
    const sys = src();
    const held: boolean[] = [];
    const realCopy = sys.copyFileNoFollow.bind(sys);
    sys.copyFileNoFollow = async (s: string, d: string, m: number, o?: { within?: string }) => {
      held.push(await sys.exists(PUBLISH_LOCK));
      if (s.endsWith("fail.png")) throw Object.assign(new Error("EIO"), { code: "EIO" });
      return realCopy(s, d, m, o);
    };
    await publishSite(sys, "/home/me/site", { now: T0 });
    expect(held).toEqual([true, true]);
    expect(await sys.exists(PUBLISH_LOCK)).toBe(false);
    sys.seedFile("/home/me/site/img/fail.png", "x");
    await expect(publishSite(sys, "/home/me/site", { now: T0 + 1000 })).rejects.toThrow("EIO");
    expect(await sys.exists(PUBLISH_LOCK)).toBe(false);
  });

  test("waits for another publish, then gives up with EBUSY and changes nothing", async () => {
    const sys = src();
    await sys.mkdir("/run/anyone-host", 0o700);
    await sys.withLock(PUBLISH_LOCK, async () => {
      await expect(publishSite(sys, "/home/me/site", { now: T0, lockTimeoutMs: 20 })).rejects.toMatchObject({ code: "EBUSY" });
    });
    expect(await sys.exists(PATHS.webRoot)).toBe(false);
  });

  test("never copies dot files or dot folders, and a huge .git does not block the publish", async () => {
    const sys = src()
      .seedFile("/home/me/site/.env", "SECRET=1")
      .seedFile("/home/me/site/img/.thumbs/x.png", "t")
      .seedLink("/home/me/site/.link", "/etc/shadow");
    for (let i = 0; i < 30_000; i++) sys.seedFile(`/home/me/site/.git/objects/${i}`, "o");
    const r = await publishSite(sys, "/home/me/site", { now: T0 });
    expect(r.files).toBe(2);
    const rel = `${PATHS.releasesDir}/${r.id}`;
    expect(sys.paths().filter((p) => p.startsWith(`${rel}/`))).toEqual([
      `${rel}/img`,
      `${rel}/img/a.png`,
      `${rel}/img/same.png`,
      `${rel}/index.html`,
    ]);
  });

  test("never prunes folders that do not look like releases", async () => {
    const sys = src().seedDir(`${PATHS.releasesDir}/keep-me`);
    for (let i = 0; i < 4; i++) await publishSite(sys, "/home/me/site", { now: T0 + i * 1000 });
    expect(await sys.readdir(PATHS.releasesDir)).toContain("keep-me");
  });
});

describe("hidden-service keys (Phase 5b, item 0)", () => {
  test("an entry named hs_ed25519_secret_key is refused, file or folder, before anything is written", async () => {
    for (const seed of [
      (s: FakeSys) => s.seedFile("/home/me/site/keys/hs_ed25519_secret_key", "k"),
      (s: FakeSys) => s.seedDir("/home/me/site/hs_ed25519_secret_key"),
    ]) {
      const sys = src();
      seed(sys);
      const before = sys.paths();
      await expect(publishSite(sys, "/home/me/site", { now: T0 })).rejects.toThrow(/hidden-service key/);
      expect(sys.paths()).toEqual(before);
    }
  });
});
