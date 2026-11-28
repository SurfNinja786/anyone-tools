import { sha256Hex } from "../hash";
import { type HttpsResponse, type Net, NetError } from "../net";
import { PATHS } from "../paths";
import { ExecError, run, type Sys, writeFileAtomic } from "../sys";
import { TIMEOUTS } from "./timeouts";

export const ANON_REPO_URL = "https://deb.en.anyone.tech";
export const ANON_KEY_URL = "https://deb.en.anyone.tech/anon.asc";
/**
 * SHA-256 of anon.asc as served on 2026-11-28 (3130 bytes, Last-Modified 18 Jan 2024,
 * key DC73B31AA1F797B180A87CBC7571AA42A0CBEFE9 "Anon Packages"). If Anyone rotates the key,
 * setup stops here until a new anyone-host release pins the new hash.
 */
export const ANON_KEY_SHA256 = "a08fb10bcd6b85ebd225a885c149d8ab98835331ab08f7122487bde94b09055b";
export const ANON_TERMS_URL = "https://www.anyone.io/terms";

/** apt-get and debconf get no terminal; the parent environment is not inherited (see ExecOptions.env). */
const NONINTERACTIVE = { DEBIAN_FRONTEND: "noninteractive" };
/** Wait for the dpkg lock instead of failing at once. */
const APT_LOCK_WAIT = ["-o", `DPkg::Lock::Timeout=${TIMEOUTS.aptLockWaitSec}`];
/**
 * /etc/anon/anonrc is a conffile and we edit it. On an upgrade that ships a new anonrc, keep ours
 * (confold) and take the default for anything else (confdef), instead of a prompt that fails with
 * "end of file on stdin at conffile prompt" and leaves anon half-configured.
 */
const KEEP_CONFFILES = ["-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"];
const CHECK_BUSY = "Wait a few minutes, or check with: ps aux | grep -E 'apt|dpkg', before running setup again.";

export class PackagesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackagesError";
  }
}

export function aptSourceLine(codename: string): string {
  return `deb [signed-by=${PATHS.aptKey}] ${ANON_REPO_URL} anon-live-${codename} main\n`;
}

async function sameBytes(sys: Sys, path: string, want: Uint8Array): Promise<boolean> {
  try {
    const have = await sys.readFile(path);
    return have.length === want.length && have.every((b, i) => b === want[i]);
  } catch {
    return false;
  }
}

/** Adds Anyone's apt key (checked against a pinned SHA-256) and source list. Idempotent. */
export async function ensureAnonRepo(sys: Sys, net: Net, codename: string, keySha256: string = ANON_KEY_SHA256): Promise<void> {
  let keyOk = false;
  try {
    keyOk = sha256Hex(await sys.readFile(PATHS.aptKey)) === keySha256;
  } catch {
    keyOk = false;
  }
  if (!keyOk) {
    let res: HttpsResponse;
    try {
      res = await net.httpsGet(ANON_KEY_URL, { maxBytes: 65_536, timeoutMs: 30_000 });
    } catch (e) {
      if (e instanceof NetError) throw new PackagesError(`could not download Anyone's apt key from ${ANON_KEY_URL}: ${e.message}`);
      throw e;
    }
    if (res.status !== 200) throw new PackagesError(`could not download Anyone's apt key: HTTP ${res.status} from ${ANON_KEY_URL}`);
    const got = sha256Hex(res.body);
    if (got !== keySha256) {
      throw new PackagesError(
        `Anyone's apt key does not match the copy anyone-host trusts (SHA-256 ${got}). Nothing was changed. ` +
          `Check https://github.com/anyone-protocol for news of a key change and update anyone-host.`,
      );
    }
    await sys.mkdir("/etc/apt/trusted.gpg.d", 0o755);
    await writeFileAtomic(sys, PATHS.aptKey, res.body, 0o644);
  }
  const line = new TextEncoder().encode(aptSourceLine(codename));
  if (!(await sameBytes(sys, PATHS.aptSource, line))) {
    await sys.mkdir("/etc/apt/sources.list.d", 0o755);
    await writeFileAtomic(sys, PATHS.aptSource, line, 0o644);
  }
}

/** Records the owner's acceptance of the Anyone terms so the anon package's preinst lets it install. */
export async function preseedTerms(sys: Sys): Promise<void> {
  try {
    await run(sys, "debconf-set-selections", [], {
      input: "anon anon/terms boolean true\n",
      env: NONINTERACTIVE,
      timeoutMs: TIMEOUTS.debconf,
    });
  } catch (e) {
    if (!(e instanceof ExecError)) throw e;
    throw new PackagesError(
      `could not record that you accepted the Anyone terms: ${e.message}. apt or dpkg may be busy ` +
        `(debconf's database is locked while they run). ${CHECK_BUSY}`,
    );
  }
}

/** apt-get update, then install anon and nginx without prompts. Upgrades an older anon. */
export async function installPackages(sys: Sys): Promise<void> {
  try {
    await run(sys, "apt-get", [...APT_LOCK_WAIT, "update"], { env: NONINTERACTIVE, timeoutMs: TIMEOUTS.aptUpdate });
    await run(sys, "apt-get", [...APT_LOCK_WAIT, ...KEEP_CONFFILES, "install", "-y", "--no-install-recommends", "anon", "nginx"], {
      env: NONINTERACTIVE,
      timeoutMs: TIMEOUTS.aptInstall,
    });
  } catch (e) {
    if (e instanceof ExecError && e.timedOut) {
      // Only apt-get itself is killed on a timeout; its dpkg children may keep running.
      throw new PackagesError(
        `installing packages timed out: ${e.message}. apt or dpkg may still be running in the background. ` +
          CHECK_BUSY,
      );
    }
    if (e instanceof ExecError && /Could not get lock|Unable to acquire the dpkg frontend lock/.test(e.stderr)) {
      throw new PackagesError(
        `another apt or dpkg is running, and it still held the package lock after ${TIMEOUTS.aptLockWaitSec / 60} minutes ` +
          `(on a new server this is usually the automatic updates). ${CHECK_BUSY} apt said: ${e.message}`,
      );
    }
    if (e instanceof ExecError) throw new PackagesError(`installing packages failed: ${e.message}`);
    throw e;
  }
}
