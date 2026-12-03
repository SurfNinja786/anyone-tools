import { posix } from "node:path";
import { sha256Hex } from "../hash";
import { type HttpsResponse, type Net, NetError } from "../net";
import { PATHS } from "../paths";
import { ExecError, run, type Sys, writeFileAtomic } from "../sys";
import { APT_LOCK_RETRY_MS, TIMEOUTS } from "./timeouts";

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
/** apt-get itself waits for the dpkg locks (not the lists or archives locks: see aptGet). */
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

/**
 * An apt pin: Anyone's repository may supply only the anon packages (its Packages list holds just
 * anon and anon-geoipdb), so a compromised repository cannot replace any other package.
 */
export const APT_PREF =
  "# Written by anyone-host: Anyone's repository may only supply the anon packages.\n" +
  "Package: anon anon-geoipdb\n" +
  "Pin: origin deb.en.anyone.tech\n" +
  "Pin-Priority: 500\n" +
  "\n" +
  "Package: *\n" +
  "Pin: origin deb.en.anyone.tech\n" +
  "Pin-Priority: -1\n";

async function sameBytes(sys: Sys, path: string, want: Uint8Array): Promise<boolean> {
  try {
    const have = await sys.readFile(path);
    return have.length === want.length && have.every((b, i) => b === want[i]);
  } catch {
    return false;
  }
}

/** Attempts at downloading the apt key, in all: one network blip must not end setup. */
export const KEY_DOWNLOAD_ATTEMPTS = 3;
/** The pause between two key download attempts. */
export const KEY_RETRY_PAUSE_MS = 5_000;

/**
 * GETs the apt key, retrying a NetError (timeout, connection) up to KEY_DOWNLOAD_ATTEMPTS
 * attempts in all, KEY_RETRY_PAUSE_MS apart. An HTTP status is returned as it is, not retried.
 */
async function downloadKey(net: Net, sleep: (ms: number) => Promise<void>): Promise<HttpsResponse> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await net.httpsGet(ANON_KEY_URL, { maxBytes: 65_536, timeoutMs: 30_000 });
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      if (attempt >= KEY_DOWNLOAD_ATTEMPTS) {
        throw new PackagesError(
          `could not download Anyone's apt key from ${ANON_KEY_URL} after ${KEY_DOWNLOAD_ATTEMPTS} attempts: ${e.message}. ` +
            `Check the server's network connection, then run setup again.`,
        );
      }
      await sleep(KEY_RETRY_PAUSE_MS);
    }
  }
}

/** Writes `content` (0644) unless the file already holds exactly it. */
async function writeIfChanged(sys: Sys, path: string, content: string): Promise<void> {
  const bytes = new TextEncoder().encode(content);
  if (await sameBytes(sys, path, bytes)) return;
  await sys.mkdir(posix.dirname(path), 0o755);
  await writeFileAtomic(sys, path, bytes, 0o644);
}

/**
 * Older releases put the key in trusted.gpg.d, where apt trusts it for every source. Removes it
 * only when it is a regular file (not followed) holding exactly the pinned key; anything else
 * there belongs to someone else and stays.
 */
async function removeLegacyKey(sys: Sys, keySha256: string, log: (line: string) => void): Promise<void> {
  if ((await sys.stat(PATHS.aptKeyLegacy))?.type !== "file") return;
  let bytes: Uint8Array;
  try {
    bytes = await sys.readFileNoFollow(PATHS.aptKeyLegacy, { maxBytes: 65_536 });
  } catch {
    return;
  }
  if (sha256Hex(bytes) !== keySha256) return;
  await sys.rm(PATHS.aptKeyLegacy);
  log(`Removed the old copy of Anyone's key from ${PATHS.aptKeyLegacy}, where apt trusted it for every package source.`);
}

/**
 * Adds Anyone's apt key (checked against a pinned SHA-256) to /etc/apt/keyrings, the source list
 * and the apt pin, and removes the key's old copy from trusted.gpg.d. Idempotent.
 * `sleep` (between download retries) is injectable for tests; `log` gets one line per change worth telling.
 */
export async function ensureAnonRepo(
  sys: Sys,
  net: Net,
  codename: string,
  keySha256: string = ANON_KEY_SHA256,
  opts: { sleep?: (ms: number) => Promise<void>; log?: (line: string) => void } = {},
): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const log = opts.log ?? (() => {});
  let keyOk = false;
  try {
    keyOk = sha256Hex(await sys.readFile(PATHS.aptKey)) === keySha256;
  } catch {
    keyOk = false;
  }
  if (!keyOk) {
    const res = await downloadKey(net, sleep);
    if (res.status !== 200) throw new PackagesError(`could not download Anyone's apt key: HTTP ${res.status} from ${ANON_KEY_URL}`);
    const got = sha256Hex(res.body);
    if (got !== keySha256) {
      throw new PackagesError(
        `Anyone's apt key does not match the copy anyone-host trusts (SHA-256 ${got}). Nothing was changed. ` +
          `Check https://github.com/anyone-protocol for news of a key change and update anyone-host.`,
      );
    }
    await sys.mkdir(posix.dirname(PATHS.aptKey), 0o755);
    await writeFileAtomic(sys, PATHS.aptKey, res.body, 0o644);
  }
  await writeIfChanged(sys, PATHS.aptSource, aptSourceLine(codename));
  await writeIfChanged(sys, PATHS.aptPref, APT_PREF);
  await removeLegacyKey(sys, keySha256, log);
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

/** apt's exit 100 for a lock someone else holds (dpkg, lists or archives). */
const LOCK_HELD = /Could not get lock|Unable to lock directory/;

class LockStillHeld extends Error {
  constructor(readonly cause: ExecError) {
    super(cause.message);
  }
}

/**
 * Runs apt-get, retrying every APT_LOCK_RETRY_MS while it exits 100 because a lock is held, until
 * TIMEOUTS.aptLockWaitSec has passed since the first attempt (measured with sys.now()).
 */
async function aptGet(sys: Sys, args: string[], timeoutMs: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  const start = sys.now();
  for (;;) {
    try {
      await run(sys, "apt-get", args, { env: NONINTERACTIVE, timeoutMs });
      return;
    } catch (e) {
      if (!(e instanceof ExecError) || e.timedOut || e.code !== 100 || !LOCK_HELD.test(e.stderr)) throw e;
      if (sys.now() - start >= TIMEOUTS.aptLockWaitSec * 1000) throw new LockStillHeld(e);
      await sleep(APT_LOCK_RETRY_MS);
    }
  }
}

/**
 * apt-get update, then install anon and nginx without prompts. Upgrades an older anon.
 * `sleep` (between lock retries) is injectable for tests.
 */
export async function installPackages(sys: Sys, opts: { sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  try {
    await aptGet(sys, [...APT_LOCK_WAIT, "update"], TIMEOUTS.aptUpdate, sleep);
    await aptGet(
      sys,
      [...APT_LOCK_WAIT, ...KEEP_CONFFILES, "install", "-y", "--no-install-recommends", "anon", "nginx"],
      TIMEOUTS.aptInstall,
      sleep,
    );
  } catch (e) {
    if (e instanceof LockStillHeld) {
      throw new PackagesError(
        `the package lock is still held after ${TIMEOUTS.aptLockWaitSec / 60} minutes: another apt or dpkg is running ` +
          `(on a new server this is usually the automatic updates). ${CHECK_BUSY} apt said: ${e.cause.message}`,
      );
    }
    if (e instanceof ExecError && e.timedOut) {
      // Only apt-get itself is killed on a timeout; its dpkg children may keep running.
      throw new PackagesError(
        `installing packages timed out: ${e.message}. apt or dpkg may still be running in the background. ` +
          CHECK_BUSY,
      );
    }
    if (e instanceof ExecError) throw new PackagesError(`installing packages failed: ${e.message}`);
    throw e;
  }
}
