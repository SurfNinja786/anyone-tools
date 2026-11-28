import { HostsListError } from "./errors";
import type { HttpResult } from "./http";
import { parseHostsDocument } from "./parse";
import { LIVE_SIGNERS } from "./signers";
import { verifyHostsDocument, type VerifiedHostsList } from "./verify";

export interface FetchDeps {
  get: (host: string, path: string) => Promise<HttpResult>;
  now: () => Date;
}

/** Tries each signer in order. Throws HostsListError with the most serious code seen. */
export async function fetchVerifiedHostsList(
  deps: FetchDeps,
  signers: readonly string[] = LIVE_SIGNERS,
): Promise<VerifiedHostsList> {
  const failures: string[] = [];
  let verifyError: HostsListError | null = null;
  for (const signer of signers) {
    try {
      const r = await deps.get(signer, "/tld/anyone");
      if (r.status !== 200) throw new HostsListError("fetch", `HTTP ${r.status}`);
      return verifyHostsDocument(parseHostsDocument(r.body), { pinnedSigners: signers, now: deps.now() });
    } catch (e) {
      const err = e instanceof HostsListError ? e : new HostsListError("fetch", (e as Error).message);
      if (err.code !== "fetch") verifyError = err;
      failures.push(`${signer}: ${err.code}: ${err.message}`);
    }
  }
  throw new HostsListError(verifyError?.code ?? "fetch", failures.join("; "));
}
