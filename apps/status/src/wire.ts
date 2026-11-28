import { fetchVerifiedHostsList, httpGet, tcpReachable, type Dial } from "@anyone-tools/hosts-list";
import type { StatusConfig } from "./config";
import type { StatusDb } from "./db";
import type { RoundDeps } from "./round";

export interface WireInputs {
  /** How to open a TCP stream to a `.anyone` host: `socksDial(...)` in production. */
  dial: Dial;
  db: StatusDb;
  log: RoundDeps["log"];
  write: RoundDeps["write"];
  /** Clock in ms. Also drives the hosts-list validity check. Default `Date.now`. */
  now?: () => number;
  /** Default: a TCP connect to `cfg.socksHost:cfg.socksPort` within 3 s. */
  socksReachable?: () => Promise<boolean>;
}

/** Wires the real round dependencies from config. main.ts passes `socksDial`; tests pass a fake dial. */
export function buildDeps(cfg: StatusConfig, w: WireInputs): RoundDeps {
  const now = w.now ?? (() => Date.now());
  const { dial } = w;
  return {
    db: w.db,
    socksReachable: w.socksReachable ?? (() => tcpReachable(cfg.socksHost, cfg.socksPort, 3_000)),
    fetchList: () =>
      fetchVerifiedHostsList({
        get: (host, path) =>
          httpGet(dial, host, path, { timeoutMs: cfg.listTimeoutMs, readBody: true, maxBodyBytes: 2_000_000 }),
        now: () => new Date(now()),
      }),
    probe: async (address) => {
      const r = await httpGet(dial, address, "/", { timeoutMs: cfg.siteTimeoutMs, readBody: false });
      return { status: r.status, ms: r.ms };
    },
    now,
    concurrency: cfg.concurrency,
    log: w.log,
    write: w.write,
  };
}
