import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/hash";
import { NetError } from "../src/net";
import { PATHS } from "../src/paths";
import {
  ANON_KEY_SHA256,
  ANON_KEY_URL,
  APT_PREF,
  aptSourceLine,
  ensureAnonRepo,
  KEY_DOWNLOAD_ATTEMPTS,
  KEY_RETRY_PAUSE_MS,
  installPackages,
  PackagesError,
  preseedTerms,
} from "../src/system/packages";
import { fakeNet } from "./helpers/fake-net";
import { FakeSys } from "./helpers/fake-sys";
import { TIMEOUTS } from "../src/system/timeouts";

const KEY = new TextEncoder().encode("-----BEGIN PGP PUBLIC KEY BLOCK-----\ntest key\n-----END PGP PUBLIC KEY BLOCK-----\n");
const KEY_HASH = sha256Hex(KEY);
const keyNet = (status = 200, body = KEY) => fakeNet({ get: (url) => (url === ANON_KEY_URL ? { status, body } : { status: 404, body: new Uint8Array() }) });

describe("sha256Hex", () => {
  test("known vector", () => {
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("ensureAnonRepo", () => {
  test("pins the real key hash", () => {
    expect(ANON_KEY_SHA256).toBe("a08fb10bcd6b85ebd225a885c149d8ab98835331ab08f7122487bde94b09055b");
  });

  test("source line matches Anyone's documented format", () => {
    expect(aptSourceLine("noble")).toBe(
      "deb [signed-by=/etc/apt/keyrings/anon.asc] https://deb.en.anyone.tech anon-live-noble main\n",
    );
  });

  test("downloads the key, checks the hash, writes key and source 0644", async () => {
    const sys = new FakeSys();
    await ensureAnonRepo(sys, keyNet(), "noble", KEY_HASH);
    expect(sys.text(PATHS.aptKey)).toBe(new TextDecoder().decode(KEY));
    expect((await sys.stat(PATHS.aptKey))?.mode).toBe(0o644);
    expect(sys.text(PATHS.aptSource)).toBe(aptSourceLine("noble"));
  });

  test("a key with the wrong hash is refused and nothing is written", async () => {
    const sys = new FakeSys();
    await expect(ensureAnonRepo(sys, keyNet(), "noble", "0".repeat(64))).rejects.toThrow(/does not match/);
    expect(await sys.exists(PATHS.aptKey)).toBe(false);
    expect(await sys.exists(PATHS.aptSource)).toBe(false);
  });

  test("a failed download is a PackagesError", async () => {
    await expect(ensureAnonRepo(new FakeSys(), keyNet(503), "noble", KEY_HASH)).rejects.toThrow(PackagesError);
  });

  test("a NetError (timeout, connection, redirect, size) on every attempt is a PackagesError naming the key URL", async () => {
    const net = fakeNet({ get: () => Promise.reject(new NetError("timed out after 30000 ms: deb.en.anyone.tech")) });
    const sleeps: number[] = [];
    const err = await ensureAnonRepo(new FakeSys(), net, "noble", KEY_HASH, { sleep: async (ms) => void sleeps.push(ms) }).catch((e) => e);
    expect(err).toBeInstanceOf(PackagesError);
    expect(err.message).toContain(ANON_KEY_URL);
    expect(err.message).toContain("timed out");
    expect(err.message).toContain(`after ${KEY_DOWNLOAD_ATTEMPTS} attempts`);
    expect(net.gets).toHaveLength(KEY_DOWNLOAD_ATTEMPTS);
    expect(sleeps).toEqual([KEY_RETRY_PAUSE_MS, KEY_RETRY_PAUSE_MS]);
  });

  test("retries a NetError: two failures, then the key downloads", async () => {
    let n = 0;
    const net = fakeNet({
      get: () => (++n <= 2 ? Promise.reject(new NetError("timed out after 30000 ms: deb.en.anyone.tech")) : { status: 200, body: KEY }),
    });
    const sleeps: number[] = [];
    const sys = new FakeSys();
    await ensureAnonRepo(sys, net, "noble", KEY_HASH, { sleep: async (ms) => void sleeps.push(ms) });
    expect(net.gets).toHaveLength(3);
    expect(sleeps).toEqual([5_000, 5_000]);
    expect(sys.text(PATHS.aptKey)).toBe(new TextDecoder().decode(KEY));
  });

  test("a hash mismatch is not retried", async () => {
    const net = keyNet();
    const sleeps: number[] = [];
    const err = await ensureAnonRepo(new FakeSys(), net, "noble", "0".repeat(64), { sleep: async (ms) => void sleeps.push(ms) }).catch((e) => e);
    expect(err).toBeInstanceOf(PackagesError);
    expect(err.message).toMatch(/does not match/);
    expect(net.gets).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  test("an HTTP error status is not retried", async () => {
    const net = keyNet(503);
    const sleeps: number[] = [];
    await expect(ensureAnonRepo(new FakeSys(), net, "noble", KEY_HASH, { sleep: async (ms) => void sleeps.push(ms) })).rejects.toThrow(PackagesError);
    expect(net.gets).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  test("keeps the key in /etc/apt/keyrings (0755), not trusted.gpg.d where apt trusts it for every source", async () => {
    expect(PATHS.aptKey).toBe("/etc/apt/keyrings/anon.asc");
    expect(PATHS.aptKeyLegacy).toBe("/etc/apt/trusted.gpg.d/anon.asc");
    const sys = new FakeSys();
    await ensureAnonRepo(sys, keyNet(), "noble", KEY_HASH);
    expect((await sys.stat("/etc/apt/keyrings"))?.mode).toBe(0o755);
    expect(await sys.exists(PATHS.aptKeyLegacy)).toBe(false);
    expect(aptSourceLine("noble")).toContain(`signed-by=${PATHS.aptKey}`);
  });

  test("removes an old copy of Anyone's key from trusted.gpg.d and says so", async () => {
    const sys = new FakeSys().seedFile(PATHS.aptKeyLegacy, KEY, 0o644);
    const lines: string[] = [];
    await ensureAnonRepo(sys, keyNet(), "noble", KEY_HASH, { log: (l) => void lines.push(l) });
    expect(await sys.exists(PATHS.aptKeyLegacy)).toBe(false);
    expect(sys.text(PATHS.aptKey)).toBe(new TextDecoder().decode(KEY));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(PATHS.aptKeyLegacy);
  });

  test("leaves any other file at the old key path alone", async () => {
    const other = "-----BEGIN PGP PUBLIC KEY BLOCK-----\nsomeone else's key\n-----END PGP PUBLIC KEY BLOCK-----\n";
    const sys = new FakeSys().seedFile(PATHS.aptKeyLegacy, other, 0o644);
    const lines: string[] = [];
    await ensureAnonRepo(sys, keyNet(), "noble", KEY_HASH, { log: (l) => void lines.push(l) });
    expect(sys.text(PATHS.aptKeyLegacy)).toBe(other);
    expect(lines).toEqual([]);
  });

  test("leaves a symlink at the old key path alone, even one pointing at a matching key", async () => {
    const sys = new FakeSys().seedFile("/root/anon.asc", KEY, 0o644).seedLink(PATHS.aptKeyLegacy, "/root/anon.asc");
    await ensureAnonRepo(sys, keyNet(), "noble", KEY_HASH);
    expect((await sys.stat(PATHS.aptKeyLegacy))?.type).toBe("symlink");
  });

  test("writes the apt pin (0644) so Anyone's repository can only supply the anon packages", async () => {
    const sys = new FakeSys();
    await ensureAnonRepo(sys, keyNet(), "noble", KEY_HASH);
    expect(PATHS.aptPref).toBe("/etc/apt/preferences.d/anon.pref");
    expect(sys.text(PATHS.aptPref)).toBe(APT_PREF);
    expect((await sys.stat(PATHS.aptPref))?.mode).toBe(0o644);
    expect(APT_PREF).toBe(
      "# Written by anyone-host: Anyone's repository may only supply the anon packages.\n" +
        "Package: anon anon-geoipdb\nPin: origin deb.en.anyone.tech\nPin-Priority: 500\n\n" +
        "Package: *\nPin: origin deb.en.anyone.tech\nPin-Priority: -1\n",
    );
  });

  test("an identical apt pin is not rewritten; a changed one is", async () => {
    const sys = new FakeSys().seedFile(PATHS.aptPref, APT_PREF, 0o600);
    await ensureAnonRepo(sys, keyNet(), "noble", KEY_HASH);
    expect((await sys.stat(PATHS.aptPref))?.mode).toBe(0o600); // identical: not rewritten
    const edited = new FakeSys().seedFile(PATHS.aptPref, "Package: *\nPin-Priority: 1000\n", 0o600);
    await ensureAnonRepo(edited, keyNet(), "noble", KEY_HASH);
    expect(edited.text(PATHS.aptPref)).toBe(APT_PREF);
    expect((await edited.stat(PATHS.aptPref))?.mode).toBe(0o644);
  });

  test("an already-correct key is not downloaded again", async () => {
    const sys = new FakeSys().seedFile(PATHS.aptKey, KEY, 0o644).seedFile(PATHS.aptSource, aptSourceLine("noble"), 0o600);
    const net = keyNet();
    await ensureAnonRepo(sys, net, "noble", KEY_HASH);
    expect(net.gets).toEqual([]);
    expect((await sys.stat(PATHS.aptSource))?.mode).toBe(0o600); // identical: not rewritten
  });
});

describe("preseedTerms and installPackages", () => {
  test("preseeds anon/terms through debconf-set-selections stdin", async () => {
    const sys = new FakeSys();
    await preseedTerms(sys);
    expect(sys.calls[0]).toEqual({
      cmd: "debconf-set-selections",
      args: [],
      opts: { input: "anon anon/terms boolean true\n", env: { DEBIAN_FRONTEND: "noninteractive" }, timeoutMs: TIMEOUTS.debconf },
    });
  });

  test("a debconf failure is a PackagesError saying apt or dpkg may be busy", async () => {
    const sys = new FakeSys().onExec((cmd) =>
      cmd === "debconf-set-selections"
        ? { code: 1, stdout: "", stderr: 'debconf: DbDriver "config": /var/cache/debconf/config.dat is locked by another process' }
        : undefined,
    );
    const err = await preseedTerms(sys).catch((e) => e);
    expect(err).toBeInstanceOf(PackagesError);
    expect(err.message).toContain("is locked by another process");
    expect(err.message).toMatch(/apt or dpkg may be busy/);
    expect(err.message).toContain("ps aux | grep -E 'apt|dpkg'");
  });

  test("runs apt-get update then a non-interactive install of anon and nginx", async () => {
    const sys = new FakeSys();
    await installPackages(sys);
    expect(sys.commands()).toEqual([
      "apt-get -o DPkg::Lock::Timeout=300 update",
      "apt-get -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold " +
        "install -y --no-install-recommends anon nginx",
    ]);
    for (const c of sys.calls) expect(c.opts?.env).toEqual({ DEBIAN_FRONTEND: "noninteractive" });
  });

  test("the apt timeouts cover the 5-minute lock wait plus 15 minutes of work", async () => {
    expect(TIMEOUTS.aptLockWaitSec).toBe(300);
    expect(TIMEOUTS.aptUpdate).toBe(20 * 60_000);
    expect(TIMEOUTS.aptInstall).toBe(20 * 60_000);
    const sys = new FakeSys();
    await installPackages(sys);
    expect(sys.calls.map((c) => c.opts?.timeoutMs)).toEqual([TIMEOUTS.aptUpdate, TIMEOUTS.aptInstall]);
  });

  test("an upgrade keeps our edited /etc/anon/anonrc instead of stopping at the conffile prompt", async () => {
    const sys = new FakeSys();
    await installPackages(sys);
    const install = sys.calls[1]!.args;
    expect(install.join(" ")).toContain("-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold");
    expect(install.indexOf("Dpkg::Options::=--force-confold")).toBeLessThan(install.indexOf("install"));
  });

  test("the dpkg lock still held after apt's own 5-minute wait gives a clear error, with no extra retries", async () => {
    const sys = new FakeSys();
    sys.onExec((cmd, args) => {
      if (cmd !== "apt-get" || !args.includes("install")) return undefined;
      sys.advance(300_000); // DPkg::Lock::Timeout: apt itself waited for the dpkg lock
      return {
        code: 100,
        stdout: "",
        stderr:
          "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1234 (unattended-upgr)\n" +
          "E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?",
      };
    });
    const sleeps: number[] = [];
    const err = await installPackages(sys, { sleep: async (ms) => void sleeps.push(ms) }).catch((e) => e);
    expect(sleeps).toEqual([]);
    expect(sys.commands().filter((c) => c.includes(" install ")).length).toBe(1);
    expect(err).toBeInstanceOf(PackagesError);
    expect(err.message).toMatch(/still held after 5 minutes/);
    expect(err.message).toMatch(/another apt or dpkg is running/);
    expect(err.message).toMatch(/automatic updates/);
    expect(err.message).toContain("ps aux | grep -E 'apt|dpkg'");
    expect(err.message).toContain("unattended-upgr");
  });

  const LISTS_LOCK = {
    code: 100,
    stdout: "",
    stderr: "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 999 (apt-get)\nE: Unable to lock directory /var/lib/apt/lists/",
  };
  /** A sleep that moves the fake clock, so the retry budget is measured with sys.now(). */
  const clockSleep = (sys: FakeSys, sleeps: number[]) => async (ms: number) => {
    sleeps.push(ms);
    sys.advance(ms);
  };

  test("the apt lists lock (not covered by DPkg::Lock::Timeout) is retried every 10 s until it is free", async () => {
    let failures = 2;
    const sys = new FakeSys().onExec((cmd, args) => (cmd === "apt-get" && args.includes("update") && failures-- > 0 ? LISTS_LOCK : undefined));
    const sleeps: number[] = [];
    await installPackages(sys, { sleep: clockSleep(sys, sleeps) });
    expect(sleeps).toEqual([10_000, 10_000]);
    expect(sys.commands().filter((c) => c.endsWith(" update")).length).toBe(3);
    expect(sys.commands().at(-1)).toContain(" install ");
  });

  test("the archives lock during install is retried too", async () => {
    let failures = 1;
    const sys = new FakeSys().onExec((cmd, args) =>
      cmd === "apt-get" && args.includes("install") && failures-- > 0
        ? { code: 100, stdout: "", stderr: "E: Could not get lock /var/cache/apt/archives/lock\nE: Unable to lock directory /var/cache/apt/archives/" }
        : undefined,
    );
    const sleeps: number[] = [];
    await installPackages(sys, { sleep: clockSleep(sys, sleeps) });
    expect(sleeps).toEqual([10_000]);
  });

  test("a lock held for the whole budget ends with the still-held message", async () => {
    const sys = new FakeSys().onExec((cmd, args) => (cmd === "apt-get" && args.includes("update") ? LISTS_LOCK : undefined));
    const sleeps: number[] = [];
    const err = await installPackages(sys, { sleep: clockSleep(sys, sleeps) }).catch((e) => e);
    expect(err).toBeInstanceOf(PackagesError);
    expect(err.message).toMatch(/still held after 5 minutes/);
    expect(err.message).toContain("/var/lib/apt/lists/lock");
    expect(err.message).toContain("ps aux | grep -E 'apt|dpkg'");
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(TIMEOUTS.aptLockWaitSec * 1000);
    expect(sys.commands().some((c) => c.includes(" install "))).toBe(false);
  });

  test("a non-lock exit 100 fails at once, with no retry", async () => {
    const sys = new FakeSys().onExec((cmd, args) =>
      cmd === "apt-get" && args.includes("update") ? { code: 100, stdout: "", stderr: "E: The repository 'x' does not have a Release file." } : undefined,
    );
    const sleeps: number[] = [];
    const err = await installPackages(sys, { sleep: clockSleep(sys, sleeps) }).catch((e) => e);
    expect(err.message).toMatch(/installing packages failed: .*Release file/);
    expect(err.message).not.toMatch(/still held/);
    expect(sleeps).toEqual([]);
    expect(sys.commands().length).toBe(1);
  });

  test("an apt failure is a PackagesError that keeps apt's message", async () => {
    const sys = new FakeSys().onExec((cmd, args) =>
      cmd === "apt-get" && args.includes("install") ? { code: 100, stdout: "", stderr: "E: Unable to locate package anon" } : undefined,
    );
    await expect(installPackages(sys)).rejects.toThrow(/Unable to locate package anon/);
  });

  test("a timeout says so, and warns that apt or dpkg may still be running", async () => {
    const sys = new FakeSys().onExec((cmd, args) =>
      cmd === "apt-get" && args.includes("install") ? { code: 124, stdout: "", stderr: "", timedOut: true } : undefined,
    );
    const err = await installPackages(sys).catch((e) => e);
    expect(err).toBeInstanceOf(PackagesError);
    expect(err.message).toMatch(/timed out/);
    expect(err.message).not.toMatch(/exit 124/);
    expect(err.message).toMatch(/may still be running/);
    expect(err.message).toContain("ps aux | grep -E 'apt|dpkg'");
  });
});
