import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/hash";
import { NetError } from "../src/net";
import { PATHS } from "../src/paths";
import {
  ANON_KEY_SHA256,
  ANON_KEY_URL,
  aptSourceLine,
  ensureAnonRepo,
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
      "deb [signed-by=/etc/apt/trusted.gpg.d/anon.asc] https://deb.en.anyone.tech anon-live-noble main\n",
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

  test("a NetError (timeout, connection, redirect, size) is a PackagesError naming the key URL", async () => {
    const net = fakeNet({ get: () => Promise.reject(new NetError("timed out after 30000 ms: deb.en.anyone.tech")) });
    const err = await ensureAnonRepo(new FakeSys(), net, "noble", KEY_HASH).catch((e) => e);
    expect(err).toBeInstanceOf(PackagesError);
    expect(err.message).toContain(ANON_KEY_URL);
    expect(err.message).toContain("timed out");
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

  test("the dpkg lock still held after the wait gives a clear error", async () => {
    const sys = new FakeSys().onExec((cmd, args) =>
      cmd === "apt-get" && args.includes("install")
        ? {
            code: 100,
            stdout: "",
            stderr:
              "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1234 (unattended-upgr)\n" +
              "E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?",
          }
        : undefined,
    );
    const err = await installPackages(sys).catch((e) => e);
    expect(err).toBeInstanceOf(PackagesError);
    expect(err.message).toMatch(/another apt or dpkg is running/);
    expect(err.message).toMatch(/automatic updates/);
    expect(err.message).toContain("ps aux | grep -E 'apt|dpkg'");
    expect(err.message).toContain("unattended-upgr");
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
