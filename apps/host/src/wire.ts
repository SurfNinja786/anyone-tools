import type { LogLevel } from "@anyone-tools/common";
import {
  fetchVerifiedHostsList,
  HostsListError,
  httpGet,
  LIVE_SIGNERS,
  TAMPER_CODES,
  type Dial,
  type FetchedHostsList,
} from "@anyone-tools/hosts-list";
import type { Net } from "./net";
import type { Sys } from "./sys";
import { anonControl, refreshDescriptor, type AnonControlDeps, type RefreshResult } from "./system/anon-control";
import { ANON_UNIT, isActive } from "./system/systemd";
import type { NetworkCheck, ProbeResult } from "./watchdog";

/** One site fetch (the spec's 60 s). */
export const SITE_TIMEOUT_MS = 60_000;
/**
 * Per signer: fetchVerifiedHostsList tries the pinned signers one after another, so a full list
 * fetch can take signers × this (3 × 30 s). Same value as apps/status's LIST_TIMEOUT_MS default.
 */
export const LIST_TIMEOUT_MS = 30_000;
const LIST_MAX_BYTES = 2_000_000;
/** anon's SOCKS port (the package defaults; anyone-host adds no SocksPort line). */
export const SOCKS_HOST = "127.0.0.1";
export const SOCKS_PORT = 9050;
/** A local TCP connect: refused at once, or accepted within milliseconds. */
export const SOCKS_CHECK_TIMEOUT_MS = 3_000;

/**
 * isActive answers that are not a fault: "activating" (starting, or rebuilding circuits after a
 * restart) and "reloading" (a HUP in progress). The hosts-list check decides those runs.
 */
const HEALTHY_ANON_STATES = new Set(["active", "activating", "reloading"]);

/** Checks of the local client that tell "anon is stuck" apart from "the network is down". */
export interface LocalClientChecks {
  /** Does anon's SOCKS port accept a TCP connection? */
  socksReachable: () => Promise<boolean>;
  /** `systemctl is-active anon@default`: "active", "failed", … or "unknown". */
  anonState: () => Promise<string>;
}

/** The real checks: tcpReachable(127.0.0.1:9050, 3 s) and isActive(anon@default) (15 s). */
export function localClientChecks(sys: Sys, net: Pick<Net, "tcpReachable">): LocalClientChecks {
  return {
    socksReachable: () => net.tcpReachable(SOCKS_HOST, SOCKS_PORT, SOCKS_CHECK_TIMEOUT_MS),
    anonState: () => isActive(sys, ANON_UNIT),
  };
}

/**
 * What anyone-host asks of the Anyone network: the first three through anon's SOCKS port, the
 * descriptor refresh through anon's control socket.
 */
export interface AnyoneNet {
  probe(address: string): Promise<ProbeResult>;
  /**
   * Asks the local anon to fetch `address`'s descriptor again (HSFETCH), so a stale cached copy
   * stops making the site look down. Never throws; "not available: ..." without a control socket.
   */
  refreshDescriptor(address: string): Promise<RefreshResult>;
  fetchList(): Promise<FetchedHostsList>;
  /** Never throws: "local" (client at fault), "network" (no signer reachable) or "ok". */
  networkCheck(): Promise<NetworkCheck>;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function makeAnyoneNet(
  dial: Dial,
  opts: {
    local: LocalClientChecks;
    /** anon's control socket; without it, refreshDescriptor answers "not available". */
    control?: AnonControlDeps;
    signers?: readonly string[];
    now?: () => Date;
    log?: (level: LogLevel, msg: string) => void;
  },
): AnyoneNet {
  const signers = opts.signers ?? LIVE_SIGNERS;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});

  /** `answered` sees the status of every signer that sent a status line. */
  const fetchTracked = async (answered: (status: number) => void): Promise<FetchedHostsList> => {
    const list = await fetchVerifiedHostsList(
      {
        get: async (host, path) => {
          const r = await httpGet(dial, host, path, { timeoutMs: LIST_TIMEOUT_MS, readBody: true, maxBodyBytes: LIST_MAX_BYTES });
          answered(r.status);
          return r;
        },
        now,
      },
      signers,
    );
    for (const r of list.rejected) log("warn", `hosts list from ${r.signer} was rejected (${r.code}): ${r.message}`);
    return list;
  };

  /** A local fault, or null when SOCKS accepts connections and anon@default is active (or activating, reloading). */
  const localFault = async (): Promise<string | null> => {
    const socks = await opts.local.socksReachable().catch(() => false);
    if (!socks) return `anon's SOCKS port ${SOCKS_HOST}:${SOCKS_PORT} refuses connections`;
    let state: string;
    try {
      state = await opts.local.anonState();
    } catch (e) {
      return `${ANON_UNIT} is unknown (${message(e)})`;
    }
    return HEALTHY_ANON_STATES.has(state) ? null : `${ANON_UNIT} is ${state}`;
  };

  return {
    async probe(address) {
      try {
        const r = await httpGet(dial, address, "/", { timeoutMs: SITE_TIMEOUT_MS, readBody: false });
        return { up: r.status < 500, detail: `HTTP ${r.status} in ${r.ms} ms` };
      } catch (e) {
        return { up: false, detail: message(e) };
      }
    },
    refreshDescriptor: (address) =>
      opts.control ? refreshDescriptor(address, opts.control) : Promise.resolve({ ok: false, detail: "not available: no control socket configured" }),
    fetchList: () => fetchTracked(() => {}),
    async networkCheck() {
      const fault = await localFault();
      if (fault) return { state: "local", detail: fault };
      let answered: number | null = null;
      try {
        const list = await fetchTracked((status) => {
          answered ??= status;
        });
        return { state: "ok", detail: `hosts list from ${list.signer}` };
      } catch (e) {
        if (e instanceof HostsListError && e.code !== "fetch") {
          // A signer answered, so the network and the local client work; the list itself is bad.
          const level = TAMPER_CODES.includes(e.code) ? "warn" : "info";
          log(level, `hosts list rejected (${e.code}): ${e.message}`);
          return { state: "ok", detail: `signers reachable, but the list was rejected (${e.code})` };
        }
        // A status line from a signer proves the whole path (anon, circuits, the hidden service) works.
        if (answered !== null) return { state: "ok", detail: `a signer answered (HTTP ${answered}), so the network works; its list was not usable` };
        return { state: "network", detail: message(e) };
      }
    },
  };
}

/**
 * The AnyoneNet the commands use (main.ts builds Ctx.anyone with it): dials through `net.dial`
 * (anon's SOCKS port), with the real local-client checks from localClientChecks(sys, net) and
 * anon's real control socket.
 */
export function hostAnyoneNet(sys: Sys, net: Net, log?: (level: LogLevel, msg: string) => void): AnyoneNet {
  return makeAnyoneNet(net.dial, { local: localClientChecks(sys, net), control: anonControl(sys), log });
}
