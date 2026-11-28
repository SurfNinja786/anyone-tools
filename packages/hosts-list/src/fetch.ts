import { HostsListError, type HostsListErrorCode } from "./errors";
import type { HttpResult } from "./http";
import { parseHostsDocument } from "./parse";
import { LIVE_SIGNERS } from "./signers";
import { verifyHostsDocument, type VerifiedHostsList } from "./verify";

export interface FetchDeps {
  get: (host: string, path: string) => Promise<HttpResult>;
  now: () => Date;
}

/** A signer whose document arrived but failed verification (unreachable signers are not listed). */
export interface RejectedSigner {
  signer: string;
  code: HostsListErrorCode;
  message: string;
}

/** A verified list plus every earlier signer whose document was rejected before this one succeeded. */
export interface FetchedHostsList extends VerifiedHostsList {
  rejected: RejectedSigner[];
}

const SEVERITY: Record<HostsListErrorCode, number> = {
  signature: 3,
  digest: 3,
  signer: 3,
  bounds: 3,
  parse: 2,
  expired: 1,
  fetch: 0,
};

/**
 * Tries each signer in order. Throws HostsListError with the most serious code seen.
 * On success, `rejected` keeps the failures of earlier signers that did serve a document, so
 * tamper evidence is not lost when a later signer succeeds.
 */
export async function fetchVerifiedHostsList(
  deps: FetchDeps,
  signers: readonly string[] = LIVE_SIGNERS,
): Promise<FetchedHostsList> {
  const failures: string[] = [];
  const rejected: RejectedSigner[] = [];
  let worst: HostsListError | null = null;
  for (const signer of signers) {
    try {
      const r = await deps.get(signer, "/tld/anyone");
      if (r.status !== 200) throw new HostsListError("fetch", `HTTP ${r.status}`);
      const verified = verifyHostsDocument(parseHostsDocument(r.body), { pinnedSigners: signers, now: deps.now() });
      return { ...verified, rejected };
    } catch (e) {
      const err =
        e instanceof HostsListError ? e : new HostsListError("fetch", e instanceof Error ? e.message : String(e));
      if (!worst || SEVERITY[err.code] > SEVERITY[worst.code]) worst = err;
      if (err.code !== "fetch") rejected.push({ signer, code: err.code, message: err.message });
      failures.push(`${signer}: ${err.code}: ${err.message}`);
    }
  }
  throw new HostsListError(worst?.code ?? "fetch", failures.join("; "));
}
