import { DOMAIN_PATTERN, isValidAddress } from "@anyone-tools/hosts-list";
import { withHostLock } from "./locks";
import { PATHS, STATE_LOCK } from "./paths";
import { readTextIfExists, writeFileAtomic, type Sys } from "./sys";

export type WatchdogOutcome = "up" | "recovered" | "down" | "network";

export interface WatchdogResult {
  at: number;
  outcome: WatchdogOutcome;
  detail: string;
}

export interface AlertsConfig {
  enabled: boolean;
  server: string;
  /** 24 lowercase letters and digits; empty until alerts are first turned on. */
  topic: string;
}

export interface HostState {
  version: 1;
  port: number | null;
  address: string | null;
  name: string | null;
  alerts: AlertsConfig;
  lastAlertAt: number | null;
  lastCheck: WatchdogResult | null;
  /** True when setup turned off nginx's stock default site; uninstall turns it back on. */
  disabledDefaultSite: boolean;
  /** Consecutive watchdog runs that ended as "network"; 0 after any other outcome but a streak-triggered repair. */
  networkStreak: number;
  /** When the watchdog last restarted anything (ms since the epoch). */
  lastRestartAt: number | null;
  /** How long after lastRestartAt the watchdog waits before restarting again; 0 = no wait. */
  restartBackoffMs: number;
}

export class StateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateError";
  }
}

export const TOPIC_PATTERN = /^[a-z0-9]{24}$/;
/** The first wait after a restart that did not fix the site; doubled after each further one. */
export const RESTART_BACKOFF_INITIAL_MS = 30 * 60_000;
export const RESTART_BACKOFF_MAX_MS = 4 * 3_600_000;
const OUTCOMES: readonly WatchdogOutcome[] = ["up", "recovered", "down", "network"];

export function defaultState(): HostState {
  return {
    version: 1,
    port: null,
    address: null,
    name: null,
    alerts: { enabled: false, server: "https://ntfy.sh", topic: "" },
    lastAlertAt: null,
    lastCheck: null,
    disabledDefaultSite: false,
    networkStreak: 0,
    lastRestartAt: null,
    restartBackoffMs: 0,
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function fail(field: string): never {
  throw new StateError(`invalid value for "${field}"`);
}

/** Parses an alert server: https://host[:port], or http://<56-character address>.anyone[:port]. */
function validAlertServer(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/") return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && isValidAddress(u.hostname);
}

/** Checks every field; unknown keys are dropped. Throws StateError naming the first bad field. */
export function validateState(v: unknown): HostState {
  if (!isObj(v)) throw new StateError("state is not a JSON object");
  if (v.version !== 1) fail("version");
  const port = v.port ?? null;
  if (port !== null && !(Number.isInteger(port) && (port as number) >= 1024 && (port as number) <= 65535)) fail("port");
  const address = v.address ?? null;
  if (address !== null && !(typeof address === "string" && isValidAddress(address))) fail("address");
  const name = v.name ?? null;
  if (name !== null && !(typeof name === "string" && DOMAIN_PATTERN.test(name))) fail("name");

  const a = v.alerts;
  if (!isObj(a)) fail("alerts");
  if (typeof a.enabled !== "boolean") fail("alerts.enabled");
  if (typeof a.server !== "string" || a.server.length === 0 || a.server.length > 2048 || !validAlertServer(a.server)) {
    fail("alerts.server");
  }
  if (typeof a.topic !== "string" || (a.topic !== "" && !TOPIC_PATTERN.test(a.topic))) fail("alerts.topic");
  if (a.enabled && !TOPIC_PATTERN.test(a.topic)) fail("alerts.topic");

  const lastAlertAt = v.lastAlertAt ?? null;
  if (lastAlertAt !== null && !isTime(lastAlertAt)) fail("lastAlertAt");

  const c = v.lastCheck ?? null;
  let lastCheck: WatchdogResult | null = null;
  if (c !== null) {
    if (!isObj(c)) fail("lastCheck");
    if (!isTime(c.at)) fail("lastCheck.at");
    if (!OUTCOMES.includes(c.outcome as WatchdogOutcome)) fail("lastCheck.outcome");
    if (typeof c.detail !== "string" || c.detail.length > 2000) fail("lastCheck.detail");
    lastCheck = { at: c.at, outcome: c.outcome as WatchdogOutcome, detail: c.detail };
  }
  const disabledDefaultSite = v.disabledDefaultSite ?? false;
  if (typeof disabledDefaultSite !== "boolean") fail("disabledDefaultSite");
  const networkStreak = v.networkStreak ?? 0;
  if (!(Number.isInteger(networkStreak) && (networkStreak as number) >= 0 && (networkStreak as number) <= 1_000_000)) fail("networkStreak");
  const lastRestartAt = v.lastRestartAt ?? null;
  if (lastRestartAt !== null && !isTime(lastRestartAt)) fail("lastRestartAt");
  const restartBackoffMs = v.restartBackoffMs ?? 0;
  if (!(Number.isInteger(restartBackoffMs) && (restartBackoffMs as number) >= 0 && (restartBackoffMs as number) <= RESTART_BACKOFF_MAX_MS)) {
    fail("restartBackoffMs");
  }

  return {
    version: 1,
    port: port as number | null,
    address: address as string | null,
    name: name as string | null,
    alerts: { enabled: a.enabled, server: a.server, topic: a.topic },
    lastAlertAt: lastAlertAt as number | null,
    lastCheck,
    disabledDefaultSite,
    networkStreak: networkStreak as number,
    lastRestartAt: lastRestartAt as number | null,
    restartBackoffMs: restartBackoffMs as number,
  };
}

/**
 * Top-level keys loadState did not recognise (written by a newer version). Kept on the loaded
 * object under a symbol, so `{ ...state, x }` carries them along and saveState writes them back,
 * while JSON.stringify and HostState never see them. Only top-level keys are kept: unknown keys
 * nested inside `alerts` or `lastCheck` are dropped by validateState and lost on the next save.
 */
const UNKNOWN_KEYS = Symbol("anyone-host.unknownStateKeys");
const KNOWN_KEYS = new Set(Object.keys(defaultState()));
type WithUnknown = HostState & { [UNKNOWN_KEYS]?: Record<string, unknown> };

/** A missing file is a fresh install. Corrupt or invalid content is an error, never silently reset. */
export async function loadState(sys: Sys, path: string = PATHS.stateFile): Promise<HostState> {
  const text = await readTextIfExists(sys, path);
  if (text === null) return defaultState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new StateError(`${path} is not valid JSON. Fix it, or move it away and run "anyone-host setup" again.`);
  }
  let state: WithUnknown;
  try {
    state = validateState(parsed);
  } catch (e) {
    throw new StateError(`${path}: ${(e as Error).message}. Fix it, or move it away and run "anyone-host setup" again.`);
  }
  const unknown = Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([k]) => !KNOWN_KEYS.has(k)));
  if (Object.keys(unknown).length > 0) state[UNKNOWN_KEYS] = unknown;
  return state;
}

/**
 * Makes `dir` (the state folder) exist at exactly 0700, owned by root:root when we are root. A
 * symlink in its place is refused (chmod gives ELOOP).
 */
export async function ensureStateDir(sys: Sys, dir: string = PATHS.stateDir, opts: { asRoot?: boolean } = {}): Promise<void> {
  await sys.mkdir(dir, 0o700);
  await sys.chmod(dir, 0o700);
  if (opts.asRoot ?? process.getuid?.() === 0) await sys.chown(dir, 0, 0);
}

/**
 * Writes atomically with mode 0600 in a 0700 directory (owned by root:root when we are root).
 * Unknown keys that loadState kept are written back; known keys always win.
 */
export async function saveState(
  sys: Sys,
  state: HostState,
  path: string = PATHS.stateFile,
  opts: { asRoot?: boolean } = {},
): Promise<void> {
  const valid = validateState(state);
  const unknown = (state as WithUnknown)[UNKNOWN_KEYS] ?? {};
  await ensureStateDir(sys, path.slice(0, path.lastIndexOf("/")), opts);
  await writeFileAtomic(sys, path, `${JSON.stringify({ ...unknown, ...valid }, null, 2)}\n`, 0o600);
}

/** Load, change, save, all under STATE_LOCK. Use it for every read-modify-write of the state. */
export async function updateState(
  sys: Sys,
  change: (state: HostState) => HostState | Promise<HostState>,
  path: string = PATHS.stateFile,
): Promise<HostState> {
  return withHostLock(sys, STATE_LOCK, async () => {
    const next = await change(await loadState(sys, path));
    await saveState(sys, next, path);
    return next;
  });
}

/**
 * updateState for a run that must not create the state (the watchdog): under STATE_LOCK, a
 * missing state file means anyone-host was uninstalled meanwhile, so nothing is written and the
 * result is null.
 */
export async function updateStateIfExists(
  sys: Sys,
  change: (state: HostState) => HostState | Promise<HostState>,
  path: string = PATHS.stateFile,
): Promise<HostState | null> {
  return withHostLock(sys, STATE_LOCK, async () => {
    if (!(await sys.exists(path))) return null;
    const next = await change(await loadState(sys, path));
    await saveState(sys, next, path);
    return next;
  });
}
