import { inflateSync } from "node:zlib";

/** "unreadable": the metadata is damaged or too large to check, so the owner should look. */
export type GpsCheck = "gps" | "none" | "unreadable";

export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_IFD_ENTRIES = 512;
const MAX_JPEG_SEGMENTS = 1024;
const MAX_PNG_CHUNKS = 10_000;
const MAX_INFLATED_BYTES = 1 << 20;
/** Across every compressed chunk of one image, so many small bombs cannot add up to gigabytes of work. */
const MAX_TOTAL_INFLATED_BYTES = 4 << 20;
const GPS_IFD_POINTER = 0x8825;
const EXIF_IFD_POINTER = 0x8769;
const GPS_LATITUDE = 0x0002;
const GPS_LONGITUDE = 0x0004;
/** Any namespace prefix, any case: exif:GPSLatitude, exifEX:GPSLongitude, drone-dji:GpsLatitude. */
const XMP_GPS = /:GPS(?:Latitude|Longitude)\b/i;
const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
const XMP_HEADER = "http://ns.adobe.com/xap/1.0/\0";
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const startsWith = (b: Uint8Array, prefix: number[]) => b.length >= prefix.length && prefix.every((v, i) => b[i] === v);
const latin1 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("latin1");

/** "gps" beats "unreadable" beats "none". */
function worst(a: GpsCheck, b: GpsCheck): GpsCheck {
  if (a === "gps" || b === "gps") return "gps";
  if (a === "unreadable" || b === "unreadable") return "unreadable";
  return "none";
}

/** A TIFF block (the payload of APP1 Exif or a PNG eXIf chunk): does IFD0 point at a GPS IFD with a position? */
export function tiffHasGps(t: Uint8Array): GpsCheck {
  if (t.length < 8) return "unreadable";
  const le = t[0] === 0x49 && t[1] === 0x49;
  if (!le && !(t[0] === 0x4d && t[1] === 0x4d)) return "unreadable";
  const dv = new DataView(t.buffer, t.byteOffset, t.byteLength);
  if (dv.getUint16(2, le) !== 42) return "unreadable";
  /** Byte offsets of each 12-byte entry, or null if the IFD is out of bounds or too big. */
  const readIfd = (offset: number): number[] | null => {
    if (offset < 8 || offset + 2 > t.length) return null;
    const count = dv.getUint16(offset, le);
    if (count > MAX_IFD_ENTRIES || offset + 2 + count * 12 > t.length) return null;
    return Array.from({ length: count }, (_, i) => offset + 2 + i * 12);
  };
  const ifd0 = readIfd(dv.getUint32(4, le));
  if (!ifd0) return "unreadable";
  const entryWithTag = (ifd: number[], tag: number) => ifd.find((p) => dv.getUint16(p, le) === tag);
  let pointer = entryWithTag(ifd0, GPS_IFD_POINTER);
  if (pointer === undefined) {
    // Some writers put the GPS pointer in the Exif sub-IFD. Follow it once, with the same bounds.
    const exifPointer = entryWithTag(ifd0, EXIF_IFD_POINTER);
    if (exifPointer === undefined) return "none";
    const exif = readIfd(dv.getUint32(exifPointer + 8, le));
    if (!exif) return "unreadable";
    pointer = entryWithTag(exif, GPS_IFD_POINTER);
    if (pointer === undefined) return "none";
  }
  const gps = readIfd(dv.getUint32(pointer + 8, le));
  if (!gps) return "gps"; // a GPS pointer we cannot follow: assume the worst
  const hasPosition = gps.some((p) => {
    const tag = dv.getUint16(p, le);
    return tag === GPS_LATITUDE || tag === GPS_LONGITUDE;
  });
  return hasPosition ? "gps" : "none";
}

/**
 * Walks JPEG marker segments up to the start of scan, checking APP1 Exif and APP1 XMP. At most
 * MAX_JPEG_SEGMENTS segments; fill bytes are not segments (every step moves forward, so the end of
 * the buffer bounds them).
 */
export function jpegHasGps(b: Uint8Array): GpsCheck {
  let result: GpsCheck = "none";
  let i = 2;
  for (let n = 0; n < MAX_JPEG_SEGMENTS; ) {
    if (i + 2 > b.length || b[i] !== 0xff) return worst(result, "unreadable");
    const m = b[i + 1]!;
    if (m === 0xff) {
      i += 1; // fill byte
      continue;
    }
    n++;
    if (m === 0xd9 || m === 0xda) return result; // end of image, or start of scan: no metadata after this
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      i += 2; // markers without a length
      continue;
    }
    if (i + 4 > b.length) return worst(result, "unreadable");
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    if (len < 2 || i + 2 + len > b.length) return worst(result, "unreadable");
    if (m === 0xe1) {
      const seg = b.subarray(i + 4, i + 2 + len);
      if (startsWith(seg, EXIF_HEADER)) result = worst(result, tiffHasGps(seg.subarray(6)));
      else if (latin1(seg.subarray(0, XMP_HEADER.length)) === XMP_HEADER && XMP_GPS.test(latin1(seg))) result = "gps";
    }
    i += 2 + len;
  }
  return worst(result, "unreadable");
}

/** Bytes of inflated output one image may still produce. */
interface InflateBudget {
  left: number;
}

/** Null when the data is damaged, inflates past 1 MiB, or would exceed what is left of the image's budget. */
function inflateBounded(data: Uint8Array, budget: InflateBudget): Uint8Array | null {
  const max = Math.min(MAX_INFLATED_BYTES, budget.left);
  if (max <= 0) return null;
  try {
    const out = new Uint8Array(inflateSync(data, { maxOutputLength: max }));
    budget.left -= out.length;
    return out;
  } catch {
    budget.left -= max; // a bomb or a damaged stream may have produced up to `max` bytes before failing
    return null;
  }
}

/** tEXt / zTXt / iTXt: does the text (usually XMP) carry GPS coordinates? */
function pngTextHasGps(type: string, data: Uint8Array, budget: InflateBudget): GpsCheck {
  const nul = data.indexOf(0);
  if (nul < 0) return "unreadable";
  let text: Uint8Array | null;
  if (type === "tEXt") {
    text = data.subarray(nul + 1);
  } else if (type === "zTXt") {
    text = inflateBounded(data.subarray(nul + 2), budget); // skip the compression method byte
  } else {
    const compressed = data[nul + 1] === 1;
    const langEnd = data.indexOf(0, nul + 3); // after the flag and method bytes
    if (langEnd < 0) return "unreadable";
    const keywordEnd = data.indexOf(0, langEnd + 1);
    if (keywordEnd < 0) return "unreadable";
    const raw = data.subarray(keywordEnd + 1);
    text = compressed ? inflateBounded(raw, budget) : raw;
  }
  if (!text) return "unreadable";
  return XMP_GPS.test(latin1(text)) ? "gps" : "none";
}

/** Walks PNG chunks, checking eXIf and the three text chunk types. */
export function pngHasGps(b: Uint8Array): GpsCheck {
  let result: GpsCheck = "none";
  const budget: InflateBudget = { left: MAX_TOTAL_INFLATED_BYTES };
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let i = 8;
  for (let n = 0; n < MAX_PNG_CHUNKS; n++) {
    if (i + 8 > b.length) return worst(result, "unreadable");
    const len = dv.getUint32(i);
    const type = latin1(b.subarray(i + 4, i + 8));
    if (len > b.length || i + 12 + len > b.length) return worst(result, "unreadable");
    const data = b.subarray(i + 8, i + 8 + len);
    if (type === "IEND") return result;
    if (type === "eXIf") result = worst(result, tiffHasGps(data));
    else if (type === "tEXt" || type === "zTXt" || type === "iTXt") result = worst(result, pngTextHasGps(type, data, budget));
    i += 12 + len;
  }
  return worst(result, "unreadable");
}

/** null: not a JPEG or PNG. Larger than MAX_IMAGE_BYTES: unreadable, never parsed. */
export function imageHasGps(b: Uint8Array): GpsCheck | null {
  if (b.length > MAX_IMAGE_BYTES) return "unreadable";
  if (startsWith(b, [0xff, 0xd8])) return jpegHasGps(b);
  if (startsWith(b, PNG_SIGNATURE)) return pngHasGps(b);
  return null;
}
