import { describe, expect, test } from "bun:test";
import { LIVE_SIGNERS } from "@anyone-tools/hosts-list";
import { NTFY_SH_WARNING, TEST_ALERT } from "../src/alerts";
import { parseArgs, runCli } from "../src/cli";
import { alertsCommand } from "../src/commands/alerts";
import { backupCommand, KEY_WARNING } from "../src/commands/backup";
import { PATHS, STATE_LOCK } from "../src/paths";
import { defaultState, loadState, saveState, TOPIC_PATTERN } from "../src/state";
import { TIMEOUTS } from "../src/system/timeouts";
import { fakeNet } from "./helpers/fake-net";
import { makeCtx } from "./helpers/ctx";
import { FakeSys } from "./helpers/fake-sys";

/** tar writes into the file it is given (keeping that file's mode), like GNU tar. */
function keysSys(): FakeSys {
  const sys = new FakeSys()
    .seedFile(`${PATHS.hsDir}/hs_ed25519_secret_key`, "secret", 0o600)
    .seedFile(`${PATHS.hsDir}/hostname`, `${LIVE_SIGNERS[0]}\n`, 0o600)
    .seedDir("/root");
  return sys.onExec((cmd, args) => {
    if (cmd === "tar") sys.seedFile(args[3]!, "TAR", (sys.node(args[3]!) as { mode: number }).mode);
    return undefined;
  });
}

const tmpLeft = async (sys: FakeSys) => ((await sys.exists(PATHS.stateTmpDir)) ? await sys.readdir(PATHS.stateTmpDir) : []);

describe("backup-keys", () => {
  test("builds the tar in the root-only temp folder, copies it out 0600, removes the temp file", async () => {
    const sys = keysSys();
    const t = makeCtx({ sys });
    expect(await backupCommand(t.ctx, parseArgs(["backup-keys", "keys.tar"]))).toBe(0);
    const tar = sys.calls.find((c) => c.cmd === "tar")!;
    expect(tar.args.slice(0, 3)).toEqual(["-C", PATHS.anonDataDir, "-cf"]);
    expect(tar.args[3]).toBe(`${PATHS.stateTmpDir}/keys-${sys.now()}-${tar.args[3]!.slice(-40, -4)}.tar`);
    expect(tar.args[3]).toMatch(new RegExp(`^${PATHS.stateTmpDir}/keys-\\d+-[0-9a-f-]{36}\\.tar$`));
    expect(tar.args[4]).toBe("anyone-site");
    expect(tar.opts?.timeoutMs).toBe(TIMEOUTS.tar);
    expect(sys.text("/root/keys.tar")).toBe("TAR");
    expect(await sys.stat("/root/keys.tar")).toMatchObject({ mode: 0o600, uid: 0, gid: 0 });
    expect(await sys.stat(PATHS.stateTmpDir)).toMatchObject({ type: "dir", mode: 0o700, uid: 0 });
    expect(await tmpLeft(sys)).toEqual([]);
    expect(await sys.readdir("/root")).toEqual(["keys.tar"]);
    expect(sys.syncedDirs).toContain("/root");
    expect(t.out[0]).toBe(KEY_WARNING);
  });

  test("the restore steps set debian-anon ownership, 0700 folders and 0600 files", async () => {
    const t = makeCtx({ sys: keysSys() });
    await backupCommand(t.ctx, parseArgs(["backup-keys", "/root/keys.tar"]));
    const out = t.out.join("\n");
    expect(out).toContain(`tar -C ${PATHS.anonDataDir} -xf '/root/keys.tar'`);
    expect(out).toContain(`chown -R debian-anon:debian-anon ${PATHS.hsDir}`);
    expect(out).toContain(`find ${PATHS.hsDir} -type d -exec chmod 700 {} +`);
    expect(out).toContain(`find ${PATHS.hsDir} -type f -exec chmod 600 {} +`);
  });

  test("refuses to overwrite without --force", async () => {
    const sys = keysSys().seedFile("/root/keys.tar", "old");
    await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/root/keys.tar"]))).rejects.toThrow(/already exists.*--force/);
    expect(sys.text("/root/keys.tar")).toBe("old");
    expect(sys.calls).toEqual([]); // refused before tar ran
  });

  test("refuses a symlink at the destination without --force, and never writes through it", async () => {
    const sys = keysSys().seedFile("/root/target", "precious").seedLink("/root/keys.tar", "/root/target");
    await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/root/keys.tar"]))).rejects.toThrow(/already exists/);
    expect(sys.text("/root/target")).toBe("precious");
  });

  test("--force replaces the file (or a symlink itself) through a sibling temp file and a rename", async () => {
    const sys = keysSys().seedFile("/root/target", "precious").seedLink("/root/keys.tar", "/root/target");
    const t = makeCtx({ sys });
    const renames: string[][] = [];
    const orig = sys.rename.bind(sys);
    sys.rename = async (from, to) => (renames.push([from, to]), orig(from, to));
    expect(await backupCommand(t.ctx, parseArgs(["backup-keys", "/root/keys.tar", "--force"]))).toBe(0);
    expect(renames.length).toBe(1);
    expect(renames[0]![0]).toMatch(/^\/root\/\.keys\.tar\.[0-9a-f-]{36}\.tmp$/);
    expect(renames[0]![1]).toBe("/root/keys.tar");
    expect(sys.node("/root/keys.tar")).toMatchObject({ kind: "file", mode: 0o600, uid: 0 });
    expect(sys.text("/root/keys.tar")).toBe("TAR");
    expect(sys.text("/root/target")).toBe("precious");
    expect(await sys.readdir("/root")).toEqual(["keys.tar", "target"]);
    expect(await tmpLeft(sys)).toEqual([]);
  });

  test("refuses to write into the published site, the site source, or the key folder (also through a symlinked folder)", async () => {
    for (const where of [`${PATHS.webRoot}/k.tar`, `${PATHS.siteSource}/k.tar`, `${PATHS.hsDir}/k.tar`, "/root/www/k.tar"]) {
      const sys = keysSys().seedDir(PATHS.webRoot).seedDir(PATHS.siteSource).seedLink("/root/www", PATHS.webRoot);
      await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", where]))).rejects.toThrow(/not inside/);
    }
  });

  test("no keys yet, or a missing folder, is a clear error", async () => {
    await expect(backupCommand(makeCtx().ctx, parseArgs(["backup-keys", "/root/k.tar"]))).rejects.toThrow(/no site keys/);
    await expect(backupCommand(makeCtx({ sys: keysSys() }).ctx, parseArgs(["backup-keys", "/nope/k.tar"]))).rejects.toThrow(/does not exist/);
  });

  test("a tar failure leaves no file behind", async () => {
    const sys = keysSys().onExec((cmd) => (cmd === "tar" ? { code: 2, stdout: "", stderr: "tar: Cannot open" } : undefined));
    await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/root/k.tar"]))).rejects.toThrow(/Cannot open/);
    expect(await sys.readdir("/root")).toEqual([]);
    expect(await tmpLeft(sys)).toEqual([]);
  });

  test("a failed copy removes both temp files", async () => {
    const sys = keysSys().seedFile("/root/k.tar", "old");
    sys.chown = async (p) => {
      if (p.startsWith("/root/")) throw Object.assign(new Error("EIO"), { code: "EIO" });
    };
    await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/root/k.tar", "--force"]))).rejects.toThrow(/EIO/);
    expect(await sys.readdir("/root")).toEqual(["k.tar"]);
    expect(sys.text("/root/k.tar")).toBe("old");
    expect(await tmpLeft(sys)).toEqual([]);
  });

  test("a symlinked temp folder is refused (ELOOP), with the owner message", async () => {
    const sys = keysSys().seedDir("/tmp/evil").seedDir(PATHS.stateDir, 0o700).seedLink(PATHS.stateTmpDir, "/tmp/evil");
    const t = makeCtx({ sys });
    expect(await runCli(["backup-keys", "/root/k.tar"], t.ctx, { "backup-keys": backupCommand })).toBe(1);
    expect(t.err.at(-1)).toBe(`error: refusing to use ${PATHS.stateTmpDir}: it is a symbolic link`);
    expect(await sys.readdir("/tmp/evil")).toEqual([]);
  });

  test("refuses folders uninstall deletes: the state folder, its tmp/, and anon's data folder", async () => {
    for (const where of [`${PATHS.stateDir}/k.tar`, `${PATHS.stateTmpDir}/k.tar`, `${PATHS.anonDataDir}/k.tar`]) {
      const sys = keysSys().seedDir(PATHS.stateTmpDir, 0o700);
      await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", where]))).rejects.toThrow(/not inside/);
      expect(sys.calls).toEqual([]);
    }
  });

  test("refuses a protected folder that is itself a symlink to elsewhere (compared after realpath)", async () => {
    const sys = keysSys().seedDir("/data/www").seedLink(PATHS.webRoot, "/data/www");
    await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/data/www/k.tar"]))).rejects.toThrow(
      new RegExp(`not inside ${PATHS.webRoot}`),
    );
  });

  test("without --force: copied to a sibling, then hard-linked into place (never overwrites); no rename", async () => {
    const sys = keysSys();
    const links: string[][] = [];
    const renames: string[][] = [];
    const link = sys.link.bind(sys);
    const rename = sys.rename.bind(sys);
    sys.link = async (a, b) => (links.push([a, b]), link(a, b));
    sys.rename = async (a, b) => (renames.push([a, b]), rename(a, b));
    expect(await backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/root/k.tar"]))).toBe(0);
    expect(links.length).toBe(1);
    expect(links[0]![0]).toMatch(/^\/root\/\.k\.tar\.[0-9a-f-]{36}\.tmp$/);
    expect(links[0]![1]).toBe("/root/k.tar");
    expect(renames.filter(([, to]) => to === "/root/k.tar")).toEqual([]);
    expect(await sys.readdir("/root")).toEqual(["k.tar"]);
  });

  test("a file that appears between the check and the link is not overwritten", async () => {
    const sys = keysSys();
    const link = sys.link.bind(sys);
    sys.link = async (a, b) => {
      sys.seedFile(b, "planted");
      return link(a, b);
    };
    await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/root/k.tar"]))).rejects.toThrow(/already exists/);
    expect(sys.text("/root/k.tar")).toBe("planted");
    expect(await sys.readdir("/root")).toEqual(["k.tar"]);
    expect(await tmpLeft(sys)).toEqual([]);
  });

  test("a file system without hard links or chown (vfat): copied in place, with a warning about its mode", async () => {
    const sys = keysSys().seedDir("/media/usb");
    sys.link = async (_a, b) => {
      throw Object.assign(new Error(`EPERM: ${b}`), { code: "EPERM", path: b });
    };
    const chown = sys.chown.bind(sys);
    sys.chown = async (p, u, g) => {
      if (p.startsWith("/media/usb/")) throw Object.assign(new Error(`EPERM: ${p}`), { code: "EPERM", path: p });
      return chown(p, u, g);
    };
    const stat = sys.stat.bind(sys);
    sys.stat = async (p) => {
      const st = await stat(p);
      return p === "/media/usb/k.tar" && st ? { ...st, mode: 0o755, uid: 1000 } : st;
    };
    const t = makeCtx({ sys });
    expect(await backupCommand(t.ctx, parseArgs(["backup-keys", "/media/usb/k.tar"]))).toBe(0);
    expect(sys.text("/media/usb/k.tar")).toBe("TAR");
    expect(await sys.readdir("/media/usb")).toEqual(["k.tar"]);
    expect(t.out.join("\n")).toContain("/media/usb/k.tar has mode 755 and owner uid 1000");
  });

  test("a destination folder other users can change, or a temporary one, is pointed out", async () => {
    const sys = keysSys().seedDir("/tmp", 0o1777).seedDir("/home/bob");
    Object.assign(sys.node("/home/bob")!, { uid: 1001 });
    const t = makeCtx({ sys });
    await backupCommand(t.ctx, parseArgs(["backup-keys", "/tmp/k.tar"]));
    expect(t.out.join("\n")).toContain("this folder is shared or temporary; move the backup somewhere you control");
    const t2 = makeCtx({ sys });
    await backupCommand(t2.ctx, parseArgs(["backup-keys", "/home/bob/k.tar"]));
    expect(t2.out.join("\n")).toContain("/home/bob is owned by uid 1001");
    const t3 = makeCtx({ sys, sudoUid: 1001 });
    await backupCommand(t3.ctx, parseArgs(["backup-keys", "/home/bob/k2.tar"]));
    expect(t3.out.join("\n")).not.toContain("owned by uid");
  });

  test("temp tars at least 1 h old, or dated in the future, are removed first; newer ones and other files are kept", async () => {
    const sys = keysSys().seedDir(PATHS.stateTmpDir, 0o700);
    const now = sys.now();
    const u = "0123abcd-0000-4000-8000-000000000000";
    const name = (ts: number) => `keys-${ts}-${u}.tar`;
    for (const n of [name(now - 3_600_000), name(now - 3_599_000), name(now + 3_600_001), name(now + 60_000), "keys-unknown.tar", "other"]) {
      sys.seedFile(`${PATHS.stateTmpDir}/${n}`, "x", 0o600);
    }
    await backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/root/k.tar"]));
    expect(await tmpLeft(sys)).toEqual([name(now - 3_599_000), name(now + 60_000), "keys-unknown.tar", "other"].sort());
  });

  test("the restore steps shell-quote the file name", async () => {
    const t = makeCtx({ sys: keysSys() });
    await backupCommand(t.ctx, parseArgs(["backup-keys", "/root/my 'keys'.tar"]));
    expect(t.out.join("\n")).toContain(`tar -C ${PATHS.anonDataDir} -xf '/root/my '\\''keys'\\''.tar'`);
  });

  test("--force onto a folder is refused with a clear message", async () => {
    const sys = keysSys().seedDir("/root/k.tar");
    await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/root/k.tar", "--force"]))).rejects.toThrow(
      /is a folder, not a file/,
    );
    expect(sys.calls).toEqual([]);
  });

  test("chown failing after the copy (without --force): nothing left behind", async () => {
    const sys = keysSys();
    sys.chown = async (p) => {
      if (p.startsWith("/root/")) throw Object.assign(new Error("EIO"), { code: "EIO" });
    };
    await expect(backupCommand(makeCtx({ sys }).ctx, parseArgs(["backup-keys", "/root/k.tar"]))).rejects.toThrow(/EIO/);
    expect(await sys.readdir("/root")).toEqual([]);
    expect(await tmpLeft(sys)).toEqual([]);
  });

  test("usage and root", async () => {
    await expect(backupCommand(makeCtx().ctx, parseArgs(["backup-keys"]))).rejects.toThrow(/usage/);
    await expect(backupCommand(makeCtx({ uid: 1000 }).ctx, parseArgs(["backup-keys", "k.tar"]))).rejects.toThrow(/needs root/);
  });
});

describe("alerts", () => {
  test("on: shows the ntfy.sh warning before asking, saves a new 24-char topic, prints the subscribe URL", async () => {
    const t = makeCtx({ interactive: true, answers: ["y"] });
    let shownBeforePrompt: string[] = [];
    let lockDuringPrompt = true;
    const prompt = t.ctx.io.prompt;
    t.ctx.io.prompt = async (q) => {
      shownBeforePrompt = [...t.out];
      lockDuringPrompt = await t.sys.exists(STATE_LOCK);
      return prompt(q);
    };
    expect(await alertsCommand(t.ctx, parseArgs(["alerts", "on"]))).toBe(0);
    expect(shownBeforePrompt[0]).toBe(NTFY_SH_WARNING);
    expect(shownBeforePrompt.join("\n")).toContain('"Server alert: Your server needs attention');
    expect(lockDuringPrompt).toBe(false);
    const s = await loadState(t.sys);
    expect(s.alerts.enabled).toBe(true);
    expect(s.alerts.topic).toMatch(TOPIC_PATTERN);
    expect(t.out.join("\n")).toContain(`https://ntfy.sh/${s.alerts.topic}`);
  });

  test("on: the topic comes from ctx.random", async () => {
    const t = makeCtx();
    t.ctx.random = (n) => new Uint8Array(n).fill(1); // "b" every time
    await alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes"]));
    expect((await loadState(t.sys)).alerts.topic).toBe("b".repeat(24));
  });

  test("on: answering no keeps alerts off", async () => {
    const t = makeCtx({ interactive: true, answers: ["n"] });
    expect(await alertsCommand(t.ctx, parseArgs(["alerts", "on"]))).toBe(1);
    expect((await loadState(t.sys)).alerts.enabled).toBe(false);
  });

  test("on: --yes works without a terminal; turning on again keeps the topic", async () => {
    const t = makeCtx();
    await alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes"]));
    const first = (await loadState(t.sys)).alerts.topic;
    await alertsCommand(t.ctx, parseArgs(["alerts", "off"]));
    await alertsCommand(t.ctx, parseArgs(["alerts", "on", "-y"]));
    expect((await loadState(t.sys)).alerts).toEqual({ enabled: true, server: "https://ntfy.sh", topic: first });
  });

  test("on: without a terminal and without --yes it refuses and changes nothing", async () => {
    const t = makeCtx();
    await expect(alertsCommand(t.ctx, parseArgs(["alerts", "on"]))).rejects.toThrow(/--yes/);
    expect(await t.sys.exists(PATHS.stateFile)).toBe(false);
  });

  test("on --server with a .anyone address: no IP warning, new topic", async () => {
    const t = makeCtx();
    await alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes", "--server", `http://${LIVE_SIGNERS[1]}`]));
    expect(t.out.join("\n")).not.toContain("will see this server's IP address");
    expect((await loadState(t.sys)).alerts.server).toBe(`http://${LIVE_SIGNERS[1]}`);
  });

  test("on --server with another clearnet server warns with its host and gets a new topic", async () => {
    const t = makeCtx();
    await alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes"]));
    const first = (await loadState(t.sys)).alerts.topic;
    await alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes", "--server", "https://ntfy.example.org"]));
    expect(t.out.join("\n")).toContain("ntfy.example.org will see this server's IP address");
    const s = (await loadState(t.sys)).alerts;
    expect(s.server).toBe("https://ntfy.example.org");
    expect(s.topic).not.toBe(first);
  });

  test("on --server stores the normalised server, and keeps the topic when only the spelling changed", async () => {
    const t = makeCtx();
    await alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes", "--server", " https://NTFY.Example.org:443/ "]));
    const first = (await loadState(t.sys)).alerts;
    expect(first.server).toBe("https://ntfy.example.org");
    await alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes", "--server", "https://ntfy.example.org/"]));
    expect((await loadState(t.sys)).alerts.topic).toBe(first.topic);
    await alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes", "--server", `http://${LIVE_SIGNERS[1].toUpperCase()}/`]));
    expect((await loadState(t.sys)).alerts.server).toBe(`http://${LIVE_SIGNERS[1]}`);
  });

  test("on --server with a bad URL changes nothing", async () => {
    const t = makeCtx();
    await expect(alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes", "--server", "http://ntfy.example.org"]))).rejects.toThrow(/https/);
    await expect(alertsCommand(t.ctx, parseArgs(["alerts", "on", "--yes", "--server", "https://ntfy.example.org/mytopic"]))).rejects.toThrow(/no path/);
    expect(await t.sys.exists(PATHS.stateFile)).toBe(false);
  });

  test("off keeps the topic for later", async () => {
    const t = makeCtx();
    await saveState(t.sys, { ...defaultState(), alerts: { enabled: true, server: "https://ntfy.sh", topic: "abcdefghijklmnopqrstuvwx" } });
    expect(await alertsCommand(t.ctx, parseArgs(["alerts", "off"]))).toBe(0);
    expect((await loadState(t.sys)).alerts).toEqual({ enabled: false, server: "https://ntfy.sh", topic: "abcdefghijklmnopqrstuvwx" });
  });

  test("test sends the test alert after showing the warning; refuses while alerts are off", async () => {
    let outAtPost: string[] = [];
    const t = makeCtx();
    const net = fakeNet({ post: () => ((outAtPost = [...t.out]), 200) });
    t.ctx.net = net;
    expect(await alertsCommand(t.ctx, parseArgs(["alerts", "test"]))).toBe(1);
    expect(net.posts).toEqual([]);
    await saveState(t.sys, { ...defaultState(), alerts: { enabled: true, server: "https://ntfy.sh", topic: "abcdefghijklmnopqrstuvwx" } });
    expect(await alertsCommand(t.ctx, parseArgs(["alerts", "test"]))).toBe(0);
    expect(net.posts[0]!.body).toBe(TEST_ALERT.body);
    expect(outAtPost).toContain(NTFY_SH_WARNING);
  });

  test("test: a server that cannot be reached is an error (exit 1) with the AlertError message", async () => {
    const t = makeCtx({ net: fakeNet({ post: () => 503 }) });
    await saveState(t.sys, { ...defaultState(), alerts: { enabled: true, server: "https://ntfy.sh", topic: "abcdefghijklmnopqrstuvwx" } });
    expect(await runCli(["alerts", "test"], t.ctx, { alerts: alertsCommand })).toBe(1);
    expect(t.err.at(-1)).toBe("error: the ntfy server answered HTTP 503");
  });

  test("usage errors", async () => {
    await expect(alertsCommand(makeCtx().ctx, parseArgs(["alerts"]))).rejects.toThrow(/usage/);
    await expect(alertsCommand(makeCtx().ctx, parseArgs(["alerts", "maybe"]))).rejects.toThrow(/usage/);
    await expect(alertsCommand(makeCtx().ctx, parseArgs(["alerts", "off", "--server", "https://x.example"]))).rejects.toThrow(/--server/);
    await expect(alertsCommand(makeCtx({ uid: 1000 }).ctx, parseArgs(["alerts", "off"]))).rejects.toThrow(/needs root/);
  });
});
