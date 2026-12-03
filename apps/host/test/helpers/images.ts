import { deflateSync } from "node:zlib";

const enc = new TextEncoder();
const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function cat(...parts: (Uint8Array | number[])[]): Uint8Array {
  const arrays = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of arrays) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}

const u16 = (n: number, le: boolean) => (le ? [n & 0xff, (n >> 8) & 0xff] : [(n >> 8) & 0xff, n & 0xff]);
const u32 = (n: number, le: boolean) =>
  le ? [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff] : [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];

function entry(tag: number, type: number, count: number, value: number[], le: boolean): number[] {
  const v = [...value, 0, 0, 0, 0].slice(0, 4);
  return [...u16(tag, le), ...u16(type, le), ...u32(count, le), ...v];
}

/**
 * A TIFF block: IFD0 with Orientation and, unless gps is "none", a GPS IFD pointer (tag 0x8825),
 * followed by the GPS IFD. "latlon" has GPSLatitudeRef and GPSLatitude; "version-only" has only
 * GPSVersionID (no location).
 */
export function tiff(opts: { gps: "latlon" | "version-only" | "none"; le?: boolean; gpsPointer?: number; ifd0Count?: number }): Uint8Array {
  const le = opts.le ?? true;
  const n = opts.gps === "none" ? 1 : 2;
  const gpsOffset = 8 + 2 + 12 * n + 4;
  const ifd0 = [...u16(opts.ifd0Count ?? n, le), ...entry(0x0112, 3, 1, u16(1, le), le)];
  if (opts.gps !== "none") ifd0.push(...entry(0x8825, 4, 1, u32(opts.gpsPointer ?? gpsOffset, le), le));
  ifd0.push(...u32(0, le));
  let gpsIfd: number[] = [];
  if (opts.gps === "latlon") {
    gpsIfd = [...u16(2, le), ...entry(0x0001, 2, 2, [0x4e, 0], le), ...entry(0x0002, 5, 3, u32(0, le), le), ...u32(0, le)];
  } else if (opts.gps === "version-only") {
    gpsIfd = [...u16(1, le), ...entry(0x0000, 1, 4, [2, 3, 0, 0], le), ...u32(0, le)];
  }
  return cat(le ? [0x49, 0x49] : [0x4d, 0x4d], u16(42, le), u32(8, le), ifd0, gpsIfd);
}

/**
 * A TIFF block whose IFD0 has only an Exif sub-IFD pointer (0x8769); the GPS IFD pointer (0x8825)
 * sits in that sub-IFD, as some cameras write it. `exifPointer` overrides the sub-IFD offset.
 */
export function tiffGpsInExifIfd(opts: { le?: boolean; exifPointer?: number; gps?: boolean } = {}): Uint8Array {
  const le = opts.le ?? true;
  const exifOffset = 8 + 2 + 12 + 4;
  const gpsOffset = exifOffset + 2 + 12 + 4;
  const ifd0 = [...u16(1, le), ...entry(0x8769, 4, 1, u32(opts.exifPointer ?? exifOffset, le), le), ...u32(0, le)];
  const exif = opts.gps === false
    ? [...u16(1, le), ...entry(0x9003, 2, 0, [], le), ...u32(0, le)]
    : [...u16(1, le), ...entry(0x8825, 4, 1, u32(gpsOffset, le), le), ...u32(0, le)];
  const gps = [...u16(1, le), ...entry(0x0002, 5, 3, u32(0, le), le), ...u32(0, le)];
  return cat(le ? [0x49, 0x49] : [0x4d, 0x4d], u16(42, le), u32(8, le), ifd0, exif, gps);
}

const segment = (marker: number, body: Uint8Array) => cat([0xff, marker, ((body.length + 2) >> 8) & 0xff, (body.length + 2) & 0xff], body);

export const app0Jfif = () => segment(0xe0, cat(latin1("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, 0, 0]));
export const app1Exif = (t: Uint8Array) => segment(0xe1, cat(latin1("Exif\0\0"), t));
export const app1Xmp = (xml: string) => segment(0xe1, cat(latin1("http://ns.adobe.com/xap/1.0/\0"), enc.encode(xml)));

/** SOI, the given segments, a minimal start of scan with a few data bytes, EOI. */
export function jpeg(...segments: Uint8Array[]): Uint8Array {
  return cat([0xff, 0xd8], ...segments, [0xff, 0xda, 0x00, 0x02, 0x12, 0x34, 0x56], [0xff, 0xd9]);
}

export interface Chunk {
  type: string;
  data: Uint8Array;
}

/** Signature, IHDR, the given chunks, IEND. CRCs are zero (the detector does not check them). */
export function png(...chunks: Chunk[]): Uint8Array {
  const ihdr: Chunk = { type: "IHDR", data: Uint8Array.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]) };
  const all = [ihdr, ...chunks, { type: "IEND", data: new Uint8Array(0) }];
  return cat(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...all.map((c) => cat(u32(c.data.length, false), latin1(c.type), c.data, [0, 0, 0, 0])),
  );
}

export const textChunk = (keyword: string, text: string): Chunk => ({ type: "tEXt", data: cat(latin1(keyword), [0], latin1(text)) });
export const ztxtChunk = (keyword: string, text: string): Chunk => ({
  type: "zTXt",
  data: cat(latin1(keyword), [0, 0], deflateSync(enc.encode(text))),
});
export const itxtChunk = (keyword: string, text: string, compressed: boolean): Chunk => ({
  type: "iTXt",
  data: cat(latin1(keyword), [0, compressed ? 1 : 0, 0], [0], [0], compressed ? deflateSync(enc.encode(text)) : enc.encode(text)),
});
export const exifChunk = (t: Uint8Array): Chunk => ({ type: "eXIf", data: t });

/** A RIFF chunk: 4-char id, little-endian u32 size, data, one pad byte when the size is odd. */
export const riffChunk = (id: string, data: Uint8Array): Uint8Array =>
  cat(latin1(id), u32(data.length, true), data, data.length % 2 ? [0] : []);

/** "RIFF" + size + "WEBP", a minimal VP8L image chunk, then the given chunks. */
export function webp(...chunks: Uint8Array[]): Uint8Array {
  const body = cat(latin1("WEBP"), riffChunk("VP8L", Uint8Array.from([0x2f, 0, 0, 0, 0])), ...chunks);
  return cat(latin1("RIFF"), u32(body.length, true), body);
}

/** An ISOBMFF-like blob (HEIC/AVIF): an ftyp box, filler, and optionally an Exif item ("Exif\0\0" + TIFF). */
export function isobmff(brand: string, exif?: Uint8Array): Uint8Array {
  const ftyp = cat(u32(16, false), latin1("ftyp"), latin1(brand), u32(0, false));
  const filler = new Uint8Array(64).fill(0x11);
  if (!exif) return cat(ftyp, filler, latin1("mdat"), filler);
  // HEIC stores the Exif item with a 4-byte offset to the TIFF header before "Exif\0\0".
  return cat(ftyp, filler, u32(6, false), latin1("Exif\0\0"), exif, filler);
}

export const XMP_WITH_GPS = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description exif:GPSLatitude="51,30.0N" exif:GPSLongitude="0,7.5W"/></rdf:RDF></x:xmpmeta>`;
export const XMP_NO_GPS = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description xmp:CreatorTool="Editor"/></rdf:RDF></x:xmpmeta>`;
export { cat };
