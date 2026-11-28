import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { addressFromPublicKey } from "../../src/address";
import { concat, utf8 } from "../../src/bytes";

const fmt = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");

export function makeSignedDoc(opts: {
  mappings: string[];
  published: Date;
  validUntil: Date;
  seed?: Uint8Array;
}): { text: string; signer: string } {
  const seed = opts.seed ?? new Uint8Array(32).fill(7);
  const signer = addressFromPublicKey(ed25519.getPublicKey(seed));
  const block = [...opts.mappings].sort().join("\n");
  const region =
    `anyone-hosts-version 1\nanyone-hosts-status signed\n` +
    `published ${fmt(opts.published)}\nvalid-until ${fmt(opts.validUntil)}\n\n` +
    (block ? `${block}\n` : "") +
    `\n` +
    `anyone-hosts-digest sha256 ${bytesToHex(sha256(utf8(block)))}\n` +
    `anyone-hosts-signature ${signer}\n`;
  const sig = ed25519.sign(concat(utf8("anyone-hosts-signature"), sha256(utf8(region))), seed);
  const b64 = Buffer.from(sig).toString("base64").match(/.{1,64}/g)!.join("\n");
  return { text: `${region}-----BEGIN SIGNATURE-----\n${b64}\n-----END SIGNATURE-----\n`, signer };
}
