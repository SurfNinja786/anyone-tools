import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { imageHasGps, jpegHasGps, MAX_IMAGE_BYTES, pngHasGps, rawScanHasGps, tiffHasGps, webpHasGps } from "../src/site/exif";
import {
  app0Jfif,
  app1Exif,
  app1Xmp,
  cat,
  exifChunk,
  isobmff,
  itxtChunk,
  jpeg,
  png,
  riffChunk,
  textChunk,
  tiff,
  tiffGpsInExifIfd,
  webp,
  XMP_NO_GPS,
  XMP_WITH_GPS,
  ztxtChunk,
} from "./helpers/images";

describe("tiffHasGps", () => {
  test("latitude/longitude in the GPS IFD, both byte orders", () => {
    expect(tiffHasGps(tiff({ gps: "latlon", le: true }))).toBe("gps");
    expect(tiffHasGps(tiff({ gps: "latlon", le: false }))).toBe("gps");
  });
  test("a GPS IFD with only the version tag holds no location", () => {
    expect(tiffHasGps(tiff({ gps: "version-only" }))).toBe("none");
  });
  test("no GPS pointer", () => {
    expect(tiffHasGps(tiff({ gps: "none" }))).toBe("none");
  });
  test("garbage and truncated headers are unreadable", () => {
    expect(tiffHasGps(Uint8Array.from([1, 2, 3]))).toBe("unreadable");
    expect(tiffHasGps(Uint8Array.from([0x49, 0x49, 43, 0, 8, 0, 0, 0]))).toBe("unreadable");
  });
  test("an IFD0 entry count over the cap or past the end is unreadable", () => {
    expect(tiffHasGps(tiff({ gps: "latlon", ifd0Count: 0xffff }))).toBe("unreadable");
    expect(tiffHasGps(tiff({ gps: "latlon", ifd0Count: 40 }))).toBe("unreadable");
  });
  test("a GPS pointer in the Exif sub-IFD is followed too, both byte orders", () => {
    expect(tiffHasGps(tiffGpsInExifIfd({ le: true }))).toBe("gps");
    expect(tiffHasGps(tiffGpsInExifIfd({ le: false }))).toBe("gps");
    expect(tiffHasGps(tiffGpsInExifIfd({ gps: false }))).toBe("none");
  });
  test("an Exif sub-IFD pointer that cannot be followed is unreadable", () => {
    expect(tiffHasGps(tiffGpsInExifIfd({ exifPointer: 0x7fffffff }))).toBe("unreadable");
  });
  test("a GPS pointer past the end is treated as GPS (assume the worst)", () => {
    expect(tiffHasGps(tiff({ gps: "latlon", gpsPointer: 0x7fffffff }))).toBe("gps");
  });
});

describe("jpegHasGps", () => {
  test("APP0 then APP1 Exif with GPS", () => {
    expect(jpegHasGps(jpeg(app0Jfif(), app1Exif(tiff({ gps: "latlon" }))))).toBe("gps");
  });
  test("no metadata, or Exif without GPS", () => {
    expect(jpegHasGps(jpeg(app0Jfif()))).toBe("none");
    expect(jpegHasGps(jpeg(app1Exif(tiff({ gps: "none" }))))).toBe("none");
  });
  test("XMP GPS tags with any prefix and any case (drone-dji:GpsLatitude)", () => {
    expect(jpegHasGps(jpeg(app1Xmp(`<rdf:Description drone-dji:GpsLatitude="51.5"/>`)))).toBe("gps");
    expect(jpegHasGps(jpeg(app1Xmp(`<rdf:Description><exifEX:GPSLongitude>0.1</exifEX:GPSLongitude></rdf:Description>`)))).toBe("gps");
    expect(jpegHasGps(jpeg(app1Xmp(`<rdf:Description exif:GPSLatitudeRef="N"/>`)))).toBe("none");
    expect(pngHasGps(png(textChunk("XML:com.adobe.xmp", `<x drone-dji:gpslongitude="1"/>`)))).toBe("gps");
  });
  test("XMP with GPS coordinates", () => {
    expect(jpegHasGps(jpeg(app1Xmp(XMP_WITH_GPS)))).toBe("gps");
    expect(jpegHasGps(jpeg(app1Xmp(XMP_NO_GPS)))).toBe("none");
  });
  test("fill bytes between segments are skipped", () => {
    const j = jpeg(app0Jfif(), app1Exif(tiff({ gps: "latlon" })));
    const withFill = cat(j.subarray(0, 2), [0xff, 0xff], j.subarray(2));
    expect(jpegHasGps(withFill)).toBe("gps");
  });
  test("any number of fill bytes is skipped: they are not segments", () => {
    const j = jpeg(app0Jfif(), app1Exif(tiff({ gps: "latlon" })));
    const fill = new Uint8Array(5000).fill(0xff);
    expect(jpegHasGps(cat(j.subarray(0, 2), fill, j.subarray(2)))).toBe("gps");
  });
  test("a segment length past the end is unreadable", () => {
    expect(jpegHasGps(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0x45]))).toBe("unreadable");
  });
  test("a megabyte of 0xFF ends quickly as unreadable", () => {
    const b = new Uint8Array(1 << 20).fill(0xff);
    b[1] = 0xd8;
    const started = performance.now();
    expect(jpegHasGps(b)).toBe("unreadable");
    expect(performance.now() - started).toBeLessThan(200);
  });
  test("GPS found before a damaged later segment still counts", () => {
    const j = jpeg(app1Exif(tiff({ gps: "latlon" })));
    expect(jpegHasGps(cat(j.subarray(0, j.length - 9), [0xff, 0xe2, 0xff]))).toBe("gps");
  });
});

describe("pngHasGps", () => {
  test("an eXIf chunk with GPS", () => {
    expect(pngHasGps(png(exifChunk(tiff({ gps: "latlon", le: false }))))).toBe("gps");
  });
  test("XMP with GPS in tEXt, zTXt, and iTXt (plain and compressed)", () => {
    expect(pngHasGps(png(textChunk("XML:com.adobe.xmp", XMP_WITH_GPS)))).toBe("gps");
    expect(pngHasGps(png(ztxtChunk("XML:com.adobe.xmp", XMP_WITH_GPS)))).toBe("gps");
    expect(pngHasGps(png(itxtChunk("XML:com.adobe.xmp", XMP_WITH_GPS, false)))).toBe("gps");
    expect(pngHasGps(png(itxtChunk("XML:com.adobe.xmp", XMP_WITH_GPS, true)))).toBe("gps");
  });
  test("plain PNGs and XMP without GPS", () => {
    expect(pngHasGps(png())).toBe("none");
    expect(pngHasGps(png(itxtChunk("XML:com.adobe.xmp", XMP_NO_GPS, true), textChunk("Comment", "hello")))).toBe("none");
  });
  test("a chunk length past the end is unreadable", () => {
    const p = png();
    const bad = cat(p.subarray(0, 8), [0x7f, 0xff, 0xff, 0xff], p.subarray(12));
    expect(pngHasGps(bad)).toBe("unreadable");
  });
  test("a compressed text chunk that inflates past 1 MiB is unreadable, quickly", () => {
    const bomb = { type: "iTXt", data: cat(Uint8Array.from([0x58, 0, 1, 0, 0, 0]), deflateSync(new Uint8Array(5_000_000).fill(65))) };
    const started = performance.now();
    expect(pngHasGps(png(bomb))).toBe("unreadable");
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("inflate budget per image", () => {
  const big = (n: number) => itxtChunk("Comment", "a".repeat(n), true);
  test("many compressed chunks, each under the 1 MiB cap, stop at the 4 MiB total as unreadable", () => {
    expect(pngHasGps(png(big(900_000), big(900_000), big(900_000)))).toBe("none");
    const many = Array.from({ length: 200 }, () => big(1_000_000));
    const started = performance.now();
    expect(pngHasGps(png(...many))).toBe("unreadable");
    expect(performance.now() - started).toBeLessThan(1000);
  });
  test("GPS found before the budget runs out still counts", () => {
    const many = Array.from({ length: 10 }, () => big(1_000_000));
    expect(pngHasGps(png(itxtChunk("XML:com.adobe.xmp", XMP_WITH_GPS, true), ...many))).toBe("gps");
  });
});

const latin1 = (t: string) => Uint8Array.from(t, (c) => c.charCodeAt(0));

describe("webpHasGps", () => {
  test("an EXIF chunk with a GPS IFD, with or without the Exif\\0\\0 prefix", () => {
    expect(webpHasGps(webp(riffChunk("EXIF", tiff({ gps: "latlon" }))))).toBe("gps");
    expect(webpHasGps(webp(riffChunk("EXIF", cat(latin1("Exif\0\0"), tiff({ gps: "latlon", le: false })))))).toBe("gps");
  });
  test("an EXIF chunk without GPS, or no metadata at all", () => {
    expect(webpHasGps(webp(riffChunk("EXIF", tiff({ gps: "none" }))))).toBe("none");
    expect(webpHasGps(webp())).toBe("none");
  });
  test("GPS in an XMP chunk", () => {
    expect(webpHasGps(webp(riffChunk("XMP ", new TextEncoder().encode(XMP_WITH_GPS))))).toBe("gps");
    expect(webpHasGps(webp(riffChunk("XMP ", new TextEncoder().encode(XMP_NO_GPS))))).toBe("none");
  });
  test("odd-sized chunks are padded, so a later chunk is still found", () => {
    expect(webpHasGps(webp(riffChunk("ICCP", Uint8Array.from([1, 2, 3])), riffChunk("EXIF", tiff({ gps: "latlon" }))))).toBe("gps");
  });
  test("a malformed file is unreadable", () => {
    expect(webpHasGps(latin1("RIFF\0\0\0\0WEBX"))).toBe("unreadable");
    expect(webpHasGps(latin1("RIFF"))).toBe("unreadable");
    const truncated = webp(riffChunk("EXIF", tiff({ gps: "none" })));
    expect(webpHasGps(truncated.subarray(0, truncated.length - 4))).toBe("unreadable");
    expect(webpHasGps(webp(riffChunk("EXIF", latin1("garbage!"))))).toBe("unreadable");
  });
});

describe("rawScanHasGps (HEIC, HEIF, AVIF, JPEG XL)", () => {
  test("an Exif\\0\\0 + TIFF block with GPS anywhere in the file", () => {
    expect(rawScanHasGps(isobmff("heic", tiff({ gps: "latlon" })))).toBe("gps");
    expect(rawScanHasGps(isobmff("heic", tiff({ gps: "latlon", le: false })))).toBe("gps");
  });
  test("an Exif block without GPS, or no Exif at all", () => {
    expect(rawScanHasGps(isobmff("heic", tiff({ gps: "none" })))).toBe("none");
    expect(rawScanHasGps(isobmff("avif"))).toBe("none");
  });
  test("XMP GPS text anywhere", () => {
    expect(rawScanHasGps(cat(isobmff("avif"), new TextEncoder().encode(XMP_WITH_GPS)))).toBe("gps");
  });
  test("an Exif TIFF header that never parses is unreadable; a later good one still counts", () => {
    const broken = cat(latin1("Exif\0\0"), Uint8Array.from([0x49, 0x49, 42, 0, 0xff, 0xff, 0xff, 0x7f]));
    expect(rawScanHasGps(cat(isobmff("avif"), broken))).toBe("unreadable");
    expect(rawScanHasGps(cat(broken, isobmff("heic", tiff({ gps: "latlon" }))))).toBe("gps");
  });
  test("Exif\\0\\0 not followed by a TIFF header is ignored", () => {
    expect(rawScanHasGps(cat(isobmff("avif"), latin1("Exif\0\0not a tiff")))).toBe("none");
  });
});

describe("imageHasGps", () => {
  test("routes WebP, TIFF and HEIC/HEIF/AVIF/JXL by file name", () => {
    expect(imageHasGps(webp(riffChunk("EXIF", tiff({ gps: "latlon" }))), "a.webp")).toBe("gps");
    expect(imageHasGps(tiff({ gps: "latlon" }), "a.tif")).toBe("gps");
    expect(imageHasGps(tiff({ gps: "latlon", le: false }), "a.TIFF")).toBe("gps");
    expect(imageHasGps(tiff({ gps: "none" }), "a.tiff")).toBe("none");
    for (const name of ["a.heic", "a.heif", "a.avif", "a.jxl"]) {
      expect(imageHasGps(isobmff("heic", tiff({ gps: "latlon" })), name)).toBe("gps");
      expect(imageHasGps(isobmff("avif"), name)).toBe("none");
    }
    expect(imageHasGps(latin1("not a webp at all"), "a.webp")).toBe("unreadable");
  });

  test("dispatches on magic bytes; null for anything else", () => {
    expect(imageHasGps(jpeg(app1Exif(tiff({ gps: "latlon" }))))).toBe("gps");
    expect(imageHasGps(png(exifChunk(tiff({ gps: "latlon" }))))).toBe("gps");
    expect(imageHasGps(new TextEncoder().encode("<html>"))).toBeNull();
  });
  test("an image over MAX_IMAGE_BYTES is unreadable without being parsed", () => {
    const huge = new Uint8Array(MAX_IMAGE_BYTES + 1);
    huge.set(jpeg(app1Exif(tiff({ gps: "latlon" }))));
    expect(imageHasGps(huge)).toBe("unreadable");
    expect(imageHasGps(huge.subarray(0, MAX_IMAGE_BYTES))).toBe("gps");
  });
  test("a damaged compressed chunk does not hide GPS in a later one", () => {
    const damaged = { type: "zTXt", data: Uint8Array.from([0x58, 0, 0, 1, 2, 3]) };
    expect(pngHasGps(png(damaged, itxtChunk("XML:com.adobe.xmp", XMP_WITH_GPS, true)))).toBe("gps");
  });
});
