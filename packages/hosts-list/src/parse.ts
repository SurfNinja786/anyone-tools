import { HostsListError } from "./errors";

export interface HostEntry {
  domain: string;
  address: string;
}

export interface HostsDocument {
  published: Date;
  validUntil: Date;
  entries: HostEntry[];
  /** Mapping lines joined with LF, no trailing LF. Input to the digest. */
  mappingBlock: string;
  digestHex: string;
  signer: string;
  /** From the first byte through the LF ending the anyone-hosts-signature line. */
  signedRegion: string;
  signature: Uint8Array;
}

const TS = "(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2})";
const HEADER = new RegExp(
  `^anyone-hosts-version 1\\nanyone-hosts-status signed\\npublished ${TS}\\nvalid-until ${TS}\\n\\n`,
);
const TAIL =
  /^anyone-hosts-digest sha256 ([0-9a-f]{64})\nanyone-hosts-signature (\S+)\n-----BEGIN SIGNATURE-----\n([A-Za-z0-9+/=\n]+)-----END SIGNATURE-----\n?$/;
const MAPPING = /^(\S+) (\S+)$/;
const DIGEST_MARKER = "\nanyone-hosts-digest sha256 ";

function fail(message: string): never {
  throw new HostsListError("parse", message);
}

function parseUtc(s: string): Date {
  const d = new Date(`${s.replace(" ", "T")}Z`);
  // Reject values Date silently normalizes, such as 2026-02-31 -> 2026-03-03.
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 19).replace("T", " ") !== s) fail(`bad timestamp: ${s}`);
  return d;
}

export function parseHostsDocument(text: string): HostsDocument {
  const header = HEADER.exec(text);
  if (!header) fail("missing or unsupported header");
  const bodyStart = header[0].length;

  const markerAt = text.indexOf(DIGEST_MARKER, bodyStart);
  if (markerAt < 0) fail("missing digest line");
  const body = text.slice(bodyStart, markerAt);
  if (body !== "" && !body.endsWith("\n")) fail("mapping block not LF-terminated");
  const mappingBlock = body === "" ? "" : body.slice(0, -1);

  const tail = text.slice(markerAt + 1);
  const t = TAIL.exec(tail);
  if (!t) fail("malformed digest/signature footer");
  const [, digestHex, signer, b64] = t as unknown as [string, string, string, string];

  const sigLineEnd = tail.indexOf("\n", tail.indexOf("anyone-hosts-signature ")) + 1;
  const signedRegion = text.slice(0, markerAt + 1 + sigLineEnd);

  const signature = new Uint8Array(Buffer.from(b64.replace(/\s/g, ""), "base64"));
  if (signature.length !== 64) fail(`signature must be 64 bytes, got ${signature.length}`);

  const entries: HostEntry[] = [];
  if (mappingBlock !== "") {
    for (const line of mappingBlock.split("\n")) {
      const m = MAPPING.exec(line);
      if (!m) fail(`malformed mapping line: ${line.slice(0, 120)}`);
      entries.push({ domain: m[1]!, address: m[2]! });
    }
  }

  return {
    published: parseUtc(header[1]!),
    validUntil: parseUtc(header[2]!),
    entries,
    mappingBlock,
    digestHex,
    signer,
    signedRegion,
    signature,
  };
}
