import { describe, expect, test } from "bun:test";
import {
  blockingFindings,
  extractCssUrls,
  extractHtmlUrls,
  formatFindings,
  isExternalUrl,
  scanSite,
  type Finding,
} from "../src/site/scan";
import { renderTemplate, TEMPLATE_NAMES } from "../src/site/templates";
import { SourceChangedError, walkSource } from "../src/site/walk";
import { FakeSys } from "./helpers/fake-sys";
import { app1Exif, exifChunk, jpeg, png, tiff } from "./helpers/images";

describe("isExternalUrl", () => {
  const cases: [string, boolean][] = [
    ["https://example.com/a.js", true],
    ["http://example.com", true],
    ["//cdn.example.com/x.css", true],
    ["HTTPS://EXAMPLE.COM", true],
    ["wss://example.com/s", true],
    ["  https://example.com  ", true],
    ["http://evil.anyone.com/x", true],
    ["http://abc.anyone/x", false],
    ["http://ANYONE.anyone", false],
    ["/local.css", false],
    ["img/a.png", false],
    ["#top", false],
    ["mailto:me@example.com", false],
    ["data:image/png;base64,AAAA", false],
    ["http://[::1", true],
  ];
  for (const [url, ext] of cases) test(`${JSON.stringify(url)} -> ${ext}`, () => expect(isExternalUrl(url)).toBe(ext));
});

describe("extractHtmlUrls", () => {
  test("splits resource loads from navigation links", () => {
    const html = `<link rel=stylesheet href="https://fonts.example/css"><script src='https://cdn.example/a.js'></script>
<img srcset="a.png 1x, https://img.example/b.png 2x"><video poster=https://v.example/p.jpg></video>
<a href="https://example.com/page">x</a><AREA HREF="https://example.org">`;
    expect(extractHtmlUrls(html)).toEqual({
      resources: ["https://fonts.example/css", "https://cdn.example/a.js", "a.png", "https://img.example/b.png", "https://v.example/p.jpg"],
      links: ["https://example.com/page", "https://example.org"],
    });
  });
});

describe("extractCssUrls", () => {
  test("url() in all quoting styles and @import with or without url()", () => {
    const css = `@import "https://a.example/x.css"; @import url('https://b.example/y.css');
body { background: url(https://c.example/bg.png) } .x { background: url( "img/local.png" ) }`;
    expect(extractCssUrls(css)).toEqual(["https://a.example/x.css", "https://b.example/y.css", "https://c.example/bg.png", "img/local.png"]);
  });
});

const GPS_JPEG = jpeg(app1Exif(tiff({ gps: "latlon" })));
const CLEAN_PNG = png(exifChunk(tiff({ gps: "none" })));

function siteSys(): FakeSys {
  return new FakeSys()
    .seedFile(
      "/s/index.html",
      `<html><head><script async src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>
<script>window.dataLayer=[];function gtag(){dataLayer.push(arguments)}gtag('js',new Date());</script>
<style>body{background:url("//cdn.example/bg.png")}</style></head>
<body><a href="https://example.com">a link</a><img src="photo.jpg"><img src="ok.png"></body></html>`,
    )
    .seedFile("/s/style.css", `@import url("https://fonts.googleapis.com/css2?family=Inter");`)
    .seedFile("/s/photo.jpg", GPS_JPEG)
    .seedFile("/s/ok.png", CLEAN_PNG)
    .seedFile("/s/.env", "SECRET=1")
    .seedFile("/s/.git/config", "[core]")
    .seedFile("/s/.git/objects/ab/cdef", "x")
    .seedFile("/s/notes/.draft/old.html", "x")
    .seedLink("/s/escape", "../../etc/passwd")
    .seedLink("/s/inside", "style.css");
}

const summary = (fs: Finding[]) => fs.map((f) => `${f.level} ${f.kind} ${f.file}`);

describe("scanSite", () => {
  test("finds every kind of risky content, one finding per dot-folder", async () => {
    expect(summary(await scanSite(siteSys(), "/s"))).toEqual([
      "warn dotfile .env",
      "warn git .git",
      "warn symlink-outside escape",
      "warn external-resource index.html",
      "warn tracker index.html",
      "warn tracker index.html",
      "warn external-resource index.html",
      "info external-link index.html",
      "warn dotfile notes/.draft",
      "warn gps photo.jpg",
      "warn external-resource style.css",
    ]);
  });

  test("details name the URL, the tracker, or the problem", async () => {
    const fs = await scanSite(siteSys(), "/s");
    expect(fs.find((f) => f.kind === "tracker")?.detail).toBe("googletagmanager.com");
    expect(fs.filter((f) => f.kind === "tracker").map((f) => f.detail)).toEqual(["googletagmanager.com", "gtag()"]);
    expect(fs.find((f) => f.kind === "gps")?.detail).toContain("location");
    expect(fs.find((f) => f.kind === "external-link")?.detail).toBe("https://example.com");
  });

  test("an unreadable image is info, not a warning", async () => {
    const sys = new FakeSys().seedFile("/s/broken.jpg", Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]));
    expect(summary(await scanSite(sys, "/s"))).toEqual(["info image-unreadable broken.jpg"]);
  });

  test("all three templates scan clean", async () => {
    for (const name of TEMPLATE_NAMES) {
      const sys = new FakeSys();
      for (const [rel, text] of Object.entries(renderTemplate(name, "T"))) sys.seedFile(`/t/${rel}`, text);
      expect({ name, findings: await scanSite(sys, "/t") }).toEqual({ name, findings: [] });
    }
  });
});

describe("scanSite reads only what the walk saw, inside the resolved folder", () => {
  test("a symlinked source folder is resolved once and scanned there", async () => {
    const sys = new FakeSys().seedFile("/srv/real/photo.jpg", GPS_JPEG).seedLink("/srv/site", "real");
    expect(summary(await scanSite(sys, "/srv/site"))).toEqual(["warn gps photo.jpg"]);
  });

  test("a file swapped for a symlink after the walk is refused (ELOOP): nothing is read through it", async () => {
    const sys = new FakeSys().seedFile("/s/index.html", "<p>x</p>").seedFile("/etc/secret.html", "<script src=https://x.example/a.js>");
    const tree = await walkSource(sys, "/s");
    await sys.rm("/s/index.html");
    await sys.symlink("/etc/secret.html", "/s/index.html");
    await expect(scanSite(sys, "/s", { tree })).rejects.toThrow(SourceChangedError);
    await expect(scanSite(sys, "/s", { tree })).rejects.toThrow("index.html changed while anyone-host was reading the folder");
  });

  test("a parent folder swapped for a symlink after the walk is refused (EXDEV)", async () => {
    const sys = new FakeSys().seedFile("/home/me/site/img/a.png", CLEAN_PNG).seedFile("/etc/img/a.png", GPS_JPEG);
    const tree = await walkSource(sys, "/home/me/site");
    await sys.rename("/home/me/site/img", "/home/me/img-away");
    await sys.symlink("/etc/img", "/home/me/site/img");
    await expect(scanSite(sys, "/home/me/site", { tree })).rejects.toThrow(/img\/a\.png changed while/);
  });

  test("a file that grew past the scan limit after the walk is refused (EFBIG)", async () => {
    const sys = new FakeSys().seedFile("/s/style.css", "body{}");
    const tree = await walkSource(sys, "/s");
    sys.seedFile("/s/style.css", new Uint8Array(5 * 1024 * 1024 + 1));
    await expect(scanSite(sys, "/s", { tree })).rejects.toThrow(SourceChangedError);
  });
});

describe("links that use .. or start with /", () => {
  test("are warnings, including a chain that is lexically inside", async () => {
    const sys = new FakeSys()
      .seedLink("/s/a/b/m", "../..")
      .seedLink("/s/x", "a/b/m/../../etc/passwd")
      .seedLink("/s/img/up", "../a.png")
      .seedLink("/s/ok", "img/a.png")
      .seedFile("/s/img/a.png", CLEAN_PNG);
    expect(summary(await scanSite(sys, "/s"))).toEqual([
      "warn symlink-outside a/b/m",
      "warn symlink-outside img/up",
      "warn symlink-outside x",
    ]);
    expect((await scanSite(sys, "/s"))[0]?.detail).toBe(
      "links may not contain .. or start with /; copy the file instead (../..); publish always refuses this",
    );
  });
});

describe("blockingFindings / formatFindings", () => {
  const fs: Finding[] = [
    { level: "warn", kind: "gps", file: "a.jpg", detail: "has GPS location data" },
    { level: "info", kind: "external-link", file: "index.html", detail: "https://x.example" },
  ];
  test("only warnings block a publish", () => {
    expect(blockingFindings(fs)).toEqual([fs[0]!]);
  });
  test("formats warnings first, one per line, sanitising file names", () => {
    const text = formatFindings([...fs, { level: "warn", kind: "dotfile", file: "bad\x1b[31m", detail: "d" }]);
    expect(text.split("\n")).toEqual([
      "  ! a.jpg: has GPS location data",
      "  ! bad\\x1b[31m: d",
      "  i index.html: https://x.example (visitors who click it leave the Anyone network)",
    ]);
  });
});
