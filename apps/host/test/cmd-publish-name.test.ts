import { describe, expect, test } from "bun:test";
import { LIVE_SIGNERS, type FetchedHostsList } from "@anyone-tools/hosts-list";
import { parseArgs, runCli } from "../src/cli";
import { nameCommand } from "../src/commands/name";
import { publishCommand } from "../src/commands/publish";
import { PATHS, STATE_LOCK } from "../src/paths";
import { NAME_POLL_INTERVAL_MS } from "../src/name/uns";
import { defaultState, loadState, saveState } from "../src/state";
import { makeCtx } from "./helpers/ctx";
import { FakeSys } from "./helpers/fake-sys";

const ADDRESS = LIVE_SIGNERS[0];

async function installed(): Promise<FakeSys> {
  const sys = new FakeSys();
  await saveState(sys, { ...defaultState(), port: 8091, address: ADDRESS });
  return sys;
}

describe("publish", () => {
  test("a clean folder is published; a relative path is resolved against the cwd", async () => {
    const sys = (await installed()).seedFile("/root/site/index.html", "<p>hello</p>");
    const t = makeCtx({ sys, cwd: "/root" });
    expect(await publishCommand(t.ctx, parseArgs(["publish", "site"]))).toBe(0);
    expect(t.out.join("\n")).toContain("Published 1 file");
    expect(await sys.readlink(PATHS.currentLink)).toMatch(/^releases\/\d{8}T\d{6}Z$/);
  });

  test("warnings block the publish unless --force", async () => {
    const sys = (await installed()).seedFile("/root/site/index.html", `<script src="https://cdn.example/x.js"></script>`);
    const t = makeCtx({ sys });
    expect(await publishCommand(t.ctx, parseArgs(["publish", "/root/site"]))).toBe(1);
    expect(t.out.join("\n")).toContain("! index.html: https://cdn.example/x.js");
    expect(t.err.join("\n")).toContain("--force");
    expect(await sys.exists(PATHS.currentLink)).toBe(false);
    expect(await publishCommand(t.ctx, parseArgs(["publish", "/root/site", "--force"]))).toBe(0);
    expect(await sys.exists(PATHS.currentLink)).toBe(true);
  });

  test("a link that leaves the folder is refused even with --force", async () => {
    const sys = (await installed()).seedFile("/root/site/index.html", "x").seedLink("/root/site/p", "../../etc/passwd");
    const t = makeCtx({ sys });
    expect(await publishCommand(t.ctx, parseArgs(["publish", "/root/site", "--force"]))).toBe(1);
    expect(t.err.join("\n")).toContain("--force cannot override");
    expect(await sys.exists(PATHS.currentLink)).toBe(false);
  });

  test("a key file or a key backup in the folder is refused even with --force", async () => {
    for (const [name, data] of [
      ["hs_ed25519_secret_key", "k"],
      ["k.bin", "== ed25519v1-secret: type0 ==\0\0\0" + "x".repeat(64)],
    ] as const) {
      const sys = (await installed()).seedFile("/root/site/index.html", "x").seedFile(`/root/site/${name}`, data);
      const t = makeCtx({ sys });
      expect(await publishCommand(t.ctx, parseArgs(["publish", "/root/site", "--force"]))).toBe(1);
      expect(t.out.join("\n")).toContain(`! ${name}: looks like a hidden-service key`);
      expect(t.err.join("\n")).toContain("--force cannot override");
      expect(await sys.exists(PATHS.currentLink)).toBe(false);
    }
  });

  test("a 0600 file blocks without --force and is published with it", async () => {
    const sys = (await installed()).seedFile("/root/site/index.html", "x").seedFile("/root/site/notes.txt", "mine", 0o600);
    const t = makeCtx({ sys });
    expect(await publishCommand(t.ctx, parseArgs(["publish", "/root/site"]))).toBe(1);
    expect(t.out.join("\n")).toContain("! notes.txt: this file is private on disk (mode 600); publishing makes it public");
    expect(await publishCommand(t.ctx, parseArgs(["publish", "/root/site", "--force"]))).toBe(0);
  });

  test("info findings alone do not block", async () => {
    const sys = (await installed()).seedFile("/root/site/index.html", `<a href="https://example.com">x</a>`);
    const t = makeCtx({ sys });
    expect(await publishCommand(t.ctx, parseArgs(["publish", "/root/site"]))).toBe(0);
    expect(t.out.join("\n")).toContain("i index.html: https://example.com");
  });

  test("a folder other users can change is shown as info, not blocking; SUDO_UID is trusted", async () => {
    const sys = (await installed()).seedDir("/home/ann/site", 0o777).seedFile("/home/ann/site/index.html", "x");
    Object.assign(sys.nodes.get("/home/ann")!, { uid: 1000 });
    const t = makeCtx({ sys, sudoUid: 1000 });
    expect(await publishCommand(t.ctx, parseArgs(["publish", "/home/ann/site"]))).toBe(0);
    const out = t.out.join("\n");
    expect(out).toContain("i /home/ann/site can be changed by other users (mode 777)");
    expect(out).not.toContain("owned by uid 1000");
    const t2 = makeCtx({ sys });
    expect(await publishCommand(t2.ctx, parseArgs(["publish", "/home/ann/site"]))).toBe(0);
    expect(t2.out.join("\n")).toContain("i /home/ann is owned by uid 1000");
  });

  test("notes a missing index.html and a missing setup", async () => {
    const sys = new FakeSys().seedFile("/root/site/page.html", "x");
    const t = makeCtx({ sys });
    expect(await publishCommand(t.ctx, parseArgs(["publish", "/root/site"]))).toBe(0);
    const out = t.out.join("\n");
    expect(out).toContain("no index.html");
    expect(out).toContain("setup has not run yet");
  });

  test("walks the folder once: scan and publish see the same tree", async () => {
    const sys = (await installed()).seedFile("/root/site/index.html", "x");
    let realpaths = 0;
    const orig = sys.realpath.bind(sys);
    sys.realpath = async (p) => (realpaths++, orig(p));
    expect(await publishCommand(makeCtx({ sys }).ctx, parseArgs(["publish", "/root/site"]))).toBe(0);
    expect(realpaths).toBe(1);
  });

  test("a file swapped after the walk: SourceChangedError's message, nothing published", async () => {
    const sys = (await installed()).seedFile("/root/site/index.html", "x").seedFile("/root/site/b.html", "y");
    const orig = sys.copyFileNoFollow.bind(sys);
    sys.copyFileNoFollow = async (src, dst, mode, opts) => {
      if (src.endsWith("b.html")) {
        sys.nodes.delete("/root/site/b.html");
        sys.seedLink("/root/site/b.html", "/etc/shadow");
      }
      return orig(src, dst, mode, opts);
    };
    const t = makeCtx({ sys });
    expect(await runCli(["publish", "/root/site"], t.ctx, { publish: publishCommand })).toBe(1);
    expect(t.err).toEqual(["error: b.html changed while anyone-host was reading the folder, or is not safe to read. Nothing was published; try again."]);
    expect(await sys.exists(PATHS.currentLink)).toBe(false);
  });

  test("needs root and exactly one folder", async () => {
    await expect(publishCommand(makeCtx({ uid: 1000 }).ctx, parseArgs(["publish", "x"]))).rejects.toThrow(/needs root/);
    await expect(publishCommand(makeCtx().ctx, parseArgs(["publish"]))).rejects.toThrow(/usage/);
  });
});

function list(entries: { domain: string; address: string }[]): FetchedHostsList {
  return { published: new Date(0), validUntil: new Date(0), signer: LIVE_SIGNERS[0], entries, dropped: [], rejected: [] };
}

describe("name", () => {
  test("prints the record, saves the name, and confirms it is live", async () => {
    const sys = await installed();
    const answers = [list([]), list([{ domain: "mysite.anyone", address: ADDRESS }])];
    const t = makeCtx({ sys, anyone: { fetchList: async () => answers.shift()! } });
    expect(await nameCommand(t.ctx, parseArgs(["name", "MySite.anyone"]))).toBe(0);
    const out = t.out.join("\n");
    expect(out).toContain("Key:   token.ANYONE.ANYONE.ANYONE.address");
    expect(out).toContain(`Value: ${ADDRESS}`);
    expect(t.out.at(-1)).toBe("✓ mysite.anyone is live");
    expect((await loadState(sys)).name).toBe("mysite.anyone");
  });

  test("polls on the monotonic clock, not the wall clock, and holds no lock while waiting", async () => {
    const sys = await installed();
    let mono = 0;
    const sleeps: number[] = [];
    const t = makeCtx({
      sys,
      sleep: async (ms) => {
        sleeps.push(ms);
        expect(await sys.exists(STATE_LOCK)).toBe(false);
        mono += ms;
        sys.advance(-3_600_000); // the wall clock steps back an hour each time
      },
    });
    t.ctx.monotonicNow = () => mono;
    expect(await nameCommand(t.ctx, parseArgs(["name", "mysite.anyone"]))).toBe(1);
    expect(sleeps.length).toBe(15);
    expect(sleeps.every((s) => s === NAME_POLL_INTERVAL_MS)).toBe(true);
    expect(t.out.at(-1)).toContain("not on the list yet");
  });

  test("a record pointing elsewhere exits 1 and says what to change", async () => {
    const other = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone";
    const t = makeCtx({ sys: await installed(), anyone: { fetchList: async () => list([{ domain: "mysite.anyone", address: other }]) } });
    expect(await nameCommand(t.ctx, parseArgs(["name", "mysite.anyone"]))).toBe(1);
    expect(t.err.join("\n")).toContain(`Change the record value to ${ADDRESS}`);
  });

  test("before setup there is no address to point at", async () => {
    const t = makeCtx();
    expect(await nameCommand(t.ctx, parseArgs(["name", "mysite.anyone"]))).toBe(1);
    expect(t.err.join("\n")).toContain("setup");
  });

  test("a bad name is refused before anything is saved", async () => {
    const sys = await installed();
    await expect(nameCommand(makeCtx({ sys }).ctx, parseArgs(["name", "mysite.com"]))).rejects.toThrow(/not a .anyone name/);
    expect((await loadState(sys)).name).toBeNull();
  });

  test("needs root and exactly one name", async () => {
    await expect(nameCommand(makeCtx({ uid: 1000 }).ctx, parseArgs(["name", "a.anyone"]))).rejects.toThrow(/needs root/);
    await expect(nameCommand(makeCtx().ctx, parseArgs(["name"]))).rejects.toThrow(/usage/);
  });
});
