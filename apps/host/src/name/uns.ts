import { sanitizeLogLine } from "@anyone-tools/common";
import { DOMAIN_PATTERN, isValidAddress, type FetchedHostsList } from "@anyone-tools/hosts-list";

export const UNS_RECORD_KEY = "token.ANYONE.ANYONE.ANYONE.address";
export const NAME_POLL_INTERVAL_MS = 2 * 60_000;
export const NAME_POLL_TIMEOUT_MS = 30 * 60_000;

export class NameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NameError";
  }
}

export function normalizeName(raw: string): string {
  const name = raw.trim().toLowerCase().replace(/\.$/, "");
  if (isValidAddress(name)) {
    throw new NameError("that is a hidden-service address, not a name. Buy a short name such as mysite.anyone at Unstoppable Domains first.");
  }
  if (!DOMAIN_PATTERN.test(name)) {
    throw new NameError(`"${sanitizeLogLine(raw.slice(0, 100))}" is not a .anyone name (for example: mysite.anyone)`);
  }
  return name;
}

/** The steps the owner does by hand. anyone-host never touches a wallet or a transaction. */
export function unsInstructions(address: string, name?: string): string {
  const n = name ?? "<your-name>.anyone";
  return `To give your site the name ${n}:

  1. Buy ${n} at Unstoppable Domains (unstoppabledomains.com), if you have not already.
  2. In your Unstoppable Domains dashboard, open the domain and find its records
     ("Records", "Crypto addresses" or "Manage", depending on the dashboard version).
  3. Add this record:
       Key:   ${UNS_RECORD_KEY}
       Value: ${address}
  4. Save it and confirm the transaction in your wallet (a small network fee on Base).
  5. Wait 5 to 30 minutes for Anyone's indexer to pick it up.

anyone-host never connects to your wallet: you do steps 1 to 4 yourself.`;
}

export type NameCheck =
  | { state: "live" }
  | { state: "other-address"; address: string }
  | { state: "absent" }
  | { state: "error"; message: string };

export function checkName(list: FetchedHostsList, name: string, address: string): NameCheck {
  const entry = list.entries.find((e) => e.domain === name);
  if (!entry) return { state: "absent" };
  return entry.address === address ? { state: "live" } : { state: "other-address", address: entry.address };
}

export interface NameWaitDeps {
  fetchList: () => Promise<FetchedHostsList>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  report: (line: string) => void;
}

function progress(check: NameCheck, name: string, elapsedMs: number, last: boolean): string {
  const at = `${Math.round(elapsedMs / 60_000)} min`;
  if (check.state === "other-address") {
    return `${name} points to a different address (${sanitizeLogLine(check.address)}). Check the record value. (${at})`;
  }
  if (check.state === "error") {
    return `Could not fetch the hosts list (${sanitizeLogLine(check.message)}).${last ? "" : " Trying again."} (${at})`;
  }
  return last ? `${name} is not on the list yet. (${at})` : `${name} is not on the list yet. Checking again in 2 minutes, for up to 30. (${at})`;
}

/** Checks now, then every intervalMs until the name maps to `address` or timeoutMs has passed. */
export async function waitForName(
  deps: NameWaitDeps,
  name: string,
  address: string,
  opts: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<NameCheck> {
  const intervalMs = opts.intervalMs ?? NAME_POLL_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? NAME_POLL_TIMEOUT_MS;
  const start = deps.now();
  for (;;) {
    let check: NameCheck;
    try {
      check = checkName(await deps.fetchList(), name, address);
    } catch (e) {
      check = { state: "error", message: e instanceof Error ? e.message : String(e) };
    }
    if (check.state === "live") return check;
    const elapsed = deps.now() - start;
    const last = elapsed + intervalMs > timeoutMs;
    deps.report(progress(check, name, elapsed, last));
    if (last) return check;
    await deps.sleep(intervalMs);
  }
}
