import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { isValidAddress, publicKeyFromAddress } from "./address";
import { concat, utf8 } from "./bytes";
import { DOMAIN_PATTERN } from "./domain";
import { HostsListError } from "./errors";
import type { HostEntry, HostsDocument } from "./parse";

export interface VerifiedHostsList {
  published: Date;
  validUntil: Date;
  signer: string;
  entries: HostEntry[];
  dropped: HostEntry[];
}

const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const MAX_WINDOW_MS = 7 * 86_400_000;
const SIGNATURE_PREFIX = utf8("anyone-hosts-signature");

export function verifyHostsDocument(
  doc: HostsDocument,
  opts: { pinnedSigners: readonly string[]; now: Date },
): VerifiedHostsList {
  if (!opts.pinnedSigners.includes(doc.signer)) {
    throw new HostsListError("signer", `signer not pinned: ${doc.signer}`);
  }
  const publicKey = publicKeyFromAddress(doc.signer);
  if (!publicKey) throw new HostsListError("signer", `signer address malformed: ${doc.signer}`);

  if (bytesToHex(sha256(utf8(doc.mappingBlock))) !== doc.digestHex) {
    throw new HostsListError("digest", "mapping block digest mismatch");
  }

  const message = concat(SIGNATURE_PREFIX, sha256(utf8(doc.signedRegion)));
  let ok = false;
  try {
    ok = ed25519.verify(doc.signature, message, publicKey);
  } catch {
    ok = false;
  }
  if (!ok) throw new HostsListError("signature", "Ed25519 signature invalid");

  if (doc.published.getTime() > opts.now.getTime() + MAX_FUTURE_SKEW_MS) {
    throw new HostsListError(
      "bounds",
      `published is in the future: ${doc.published.toISOString()} (local clock ${opts.now.toISOString()} may be behind)`,
    );
  }
  if (doc.validUntil.getTime() < doc.published.getTime()) {
    throw new HostsListError("bounds", "valid-until is before published");
  }
  if (doc.validUntil.getTime() - doc.published.getTime() > MAX_WINDOW_MS) {
    throw new HostsListError("bounds", "validity window exceeds 7 days");
  }

  if (doc.validUntil.getTime() <= opts.now.getTime()) {
    throw new HostsListError("expired", `list expired at ${doc.validUntil.toISOString()}`);
  }

  const entries: HostEntry[] = [];
  const dropped: HostEntry[] = [];
  // A domain maps to one site: the first valid line for it wins, later lines are dropped.
  const seen = new Set<string>();
  for (const e of doc.entries) {
    const keep = DOMAIN_PATTERN.test(e.domain) && isValidAddress(e.address) && !seen.has(e.domain);
    if (keep) seen.add(e.domain);
    (keep ? entries : dropped).push(e);
  }
  return { published: doc.published, validUntil: doc.validUntil, signer: doc.signer, entries, dropped };
}
