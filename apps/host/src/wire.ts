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
import type { NetworkCheck, ProbeResult } from "./watchdog";

/** One site fetch (the spec's 60 s). */
export const SITE_TIMEOUT_MS = 60_000;
/**
 * Per signer: fetchVerifiedHostsList tries the pinned signers one after another, so a full list
 * fetch can take signers × this (3 × 30 s). Same value as apps/status's LIST_TIMEOUT_MS default.
 */
export const LIST_TIMEOUT_MS = 30_000;
const LIST_MAX_BYTES = 2_000_000;

/** The three things anyone-host asks of the Anyone network, all through anon's SOCKS port. */
export interface AnyoneNet {
  probe(address: string): Promise<ProbeResult>;
  fetchList(): Promise<FetchedHostsList>;
  networkCheck(): Promise<NetworkCheck>;
}

export function makeAnyoneNet(
  dial: Dial,
  opts: { signers?: readonly string[]; now?: () => Date; log?: (level: LogLevel, msg: string) => void } = {},
): AnyoneNet {
  const signers = opts.signers ?? LIVE_SIGNERS;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});

  const fetchList = async (): Promise<FetchedHostsList> => {
    const list = await fetchVerifiedHostsList(
      { get: (host, path) => httpGet(dial, host, path, { timeoutMs: LIST_TIMEOUT_MS, readBody: true, maxBodyBytes: LIST_MAX_BYTES }), now },
      signers,
    );
    for (const r of list.rejected) log("warn", `hosts list from ${r.signer} was rejected (${r.code}): ${r.message}`);
    return list;
  };

  return {
    async probe(address) {
      try {
        const r = await httpGet(dial, address, "/", { timeoutMs: SITE_TIMEOUT_MS, readBody: false });
        return { up: r.status < 500, detail: `HTTP ${r.status} in ${r.ms} ms` };
      } catch (e) {
        return { up: false, detail: e instanceof Error ? e.message : String(e) };
      }
    },
    fetchList,
    async networkCheck() {
      try {
        const list = await fetchList();
        return { ok: true, detail: `hosts list from ${list.signer}` };
      } catch (e) {
        if (e instanceof HostsListError && e.code !== "fetch") {
          // A signer answered, so the network and the local client work; the list itself is bad.
          const level = TAMPER_CODES.includes(e.code) ? "warn" : "info";
          log(level, `hosts list rejected (${e.code}): ${e.message}`);
          return { ok: true, detail: `signers reachable, but the list was rejected (${e.code})` };
        }
        return { ok: false, detail: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}
