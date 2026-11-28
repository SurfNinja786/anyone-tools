import { PATHS } from "../paths";
import { readTextIfExists, type Sys } from "../sys";
import { TIMEOUTS } from "./timeouts";

/**
 * Codenames whose anon-live-<codename> dist carries anon 0.4.10.2 (checked 2026-11-28 at
 * https://deb.en.anyone.tech/dists/). oracular only has 0.4.9.11; there is no trixie dist yet.
 */
export const SUPPORTED_CODENAMES = ["bullseye", "bookworm", "focal", "jammy", "noble"] as const;

/** .anyone addresses need anon 0.4.10.2 or newer; 0.4.9.x computes .anon checksums. */
export const MIN_ANON_VERSION: readonly [number, number, number, number] = [0, 4, 10, 2];

export interface Platform {
  distro: "debian" | "ubuntu";
  codename: string;
  arch: "amd64" | "arm64";
  pretty: string;
}

export class DetectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DetectError";
  }
}

export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]!)) value = value.slice(1, -1);
    out[m[1]!] = value;
  }
  return out;
}

/** Pure: every check that must pass before anyone-host changes anything. */
export function detectPlatform(osRelease: string, nodeArch: string, uid: number): Platform {
  if (uid !== 0) throw new DetectError("anyone-host needs root. Run it with sudo, for example: sudo anyone-host setup");
  const os = parseOsRelease(osRelease);
  const id = os.ID ?? "";
  const pretty = os.PRETTY_NAME ?? (id || "an unknown system");
  if (id !== "debian" && id !== "ubuntu") {
    throw new DetectError(`This system is ${pretty}. anyone-host supports Debian and Ubuntu only.`);
  }
  const codename = os.VERSION_CODENAME ?? "";
  if (!(SUPPORTED_CODENAMES as readonly string[]).includes(codename)) {
    throw new DetectError(
      `${pretty} (${codename || "no codename"}) is not supported yet: Anyone's package repository has anon 0.4.10.2 ` +
        `or newer only for ${SUPPORTED_CODENAMES.join(", ")}.`,
    );
  }
  const arch = nodeArch === "x64" ? "amd64" : nodeArch === "arm64" ? "arm64" : null;
  if (!arch) throw new DetectError(`This machine's architecture is ${nodeArch}. anyone-host supports amd64 and arm64 only.`);
  return { distro: id as Platform["distro"], codename, arch, pretty };
}

export async function detect(sys: Sys, env: { arch: string; uid: number }): Promise<Platform> {
  if (env.uid !== 0) return detectPlatform("", env.arch, env.uid); // the root message comes first
  const text = await readTextIfExists(sys, PATHS.osRelease);
  if (text === null) throw new DetectError(`${PATHS.osRelease} is missing, so this system cannot be identified.`);
  return detectPlatform(text, env.arch, env.uid);
}

export type Version4 = readonly [number, number, number, number];

export function parseAnonVersion(output: string): Version4 | null {
  const m = /Anon version (\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(output);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : null;
}

export function compareVersions(a: Version4, b: Version4): number {
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

/** Returns the installed version as "a.b.c.d", or throws DetectError. */
export async function checkAnonVersion(sys: Sys): Promise<string> {
  const r = await sys.exec(PATHS.anonBin, ["--version"], { timeoutMs: TIMEOUTS.anonVersion });
  if (r.timedOut) throw new DetectError(`${PATHS.anonBin} --version timed out, so the anon version could not be checked.`);
  if (r.code === 126) {
    throw new DetectError(
      `anon is installed but cannot be executed (${PATHS.anonBin} --version failed with exit 126). ` +
        `Check its permissions, or run: apt-get install --reinstall anon`,
    );
  }
  if (r.code === 127) throw new DetectError(`anon is not installed (${PATHS.anonBin} --version failed with exit 127).`);
  if (r.code !== 0) {
    throw new DetectError(`${PATHS.anonBin} --version failed with exit ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  }
  const v = parseAnonVersion(r.stdout);
  if (!v) throw new DetectError(`could not read the anon version from: ${r.stdout.trim().slice(0, 200)}`);
  const text = v.join(".");
  if (compareVersions(v, MIN_ANON_VERSION) < 0) {
    throw new DetectError(
      `anon ${text} is too old: .anyone addresses need anon ${MIN_ANON_VERSION.join(".")} or newer ` +
        `(0.4.9.x still uses the old .anon names). Run: apt-get update && apt-get install anon`,
    );
  }
  return text;
}
