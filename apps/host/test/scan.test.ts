import { describe, expect, test } from "bun:test";
import {
  blockingFindings,
  cssUnescape,
  findTextUrls,
  extractCssUrls,
  decodeEntities,
  extractHtmlUrls,
  FINDING_TEXT,
  formatFindings,
  isExternalUrl,
  scanSite,
  type Finding,
} from "../src/site/scan";
import { renderTemplate, TEMPLATE_NAMES } from "../src/site/templates";
import { SourceChangedError, walkSource } from "../src/site/walk";
import { gzipSync } from "node:zlib";
import { FakeSys } from "./helpers/fake-sys";
import { MAX_IMAGE_BYTES } from "../src/site/exif";
import { app1Exif, exifChunk, isobmff, jpeg, png, riffChunk, tiff, webp } from "./helpers/images";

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
    ["\\\\host/a.png", true], // \\host: browsers read backslashes as slashes
    ["/\\host/a.png", true],
    ["ht\ttps://x.example", true], // tabs, CR and LF are stripped from URLs
    ["\n//x.example/a.png", true],
    ["\x01https://x.example", true], // leading control characters are stripped
    ["img\\a.png", false],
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
      redirects: [],
      unscannable: 0,
    });
  });

  test("a > inside a quoted value does not end the tag", () => {
    expect(extractHtmlUrls(`<img alt="a > b" src="https://cdn.example/a.png">`).resources).toEqual(["https://cdn.example/a.png"]);
    expect(extractHtmlUrls(`<img alt='a > b' src=https://cdn.example/b.png>`).resources).toEqual(["https://cdn.example/b.png"]);
  });

  test("a / separates attributes, as it does in browsers", () => {
    expect(extractHtmlUrls(`<img/src="https://cdn.example/a.png">`).resources).toEqual(["https://cdn.example/a.png"]);
    expect(extractHtmlUrls(`<img alt="x"/src="https://cdn.example/b.png"/>`).resources).toEqual(["https://cdn.example/b.png"]);
  });

  test("a src= inside another attribute's quoted value is not an attribute", () => {
    expect(extractHtmlUrls(`<img data-note="src=https://x.example" src="ok.png">`).resources).toEqual(["ok.png"]);
  });

  test("HTML entities in values are decoded, with or without the semicolon", () => {
    expect(extractHtmlUrls(`<img src="https&#58;//x.example/a.png">`).resources).toEqual(["https://x.example/a.png"]);
    expect(extractHtmlUrls(`<img src="&#x2F;&#x2F;host.example/a.png">`).resources).toEqual(["//host.example/a.png"]);
    expect(extractHtmlUrls(`<img src="https&colon;&sol;&sol;x.example&#47b.png">`).resources).toEqual(["https://x.example/b.png"]);
    expect(extractHtmlUrls(`<a href="?a=1&amp;b=2&lt;&gt;&quot;&apos;">`).links).toEqual([`?a=1&b=2<>"'`]);
    expect(extractHtmlUrls(`<img src="&#99999999;&#0;x">`).resources).toEqual(["\uFFFD\uFFFDx"]);
    expect(extractHtmlUrls(`<img src="&bsol;&bsol;evil.example/a.png">`).resources).toEqual(["\\\\evil.example/a.png"]);
    expect(isExternalUrl(extractHtmlUrls(`<img src="&bsol;&bsolevil.example/a.png">`).resources[0]!)).toBe(true);
  });

  test("numeric references take any number of digits; ASCII named references are decoded", () => {
    expect(decodeEntities("https&#0000000000058;//a&#x000000002F;b")).toBe("https://a/b");
    expect(decodeEntities("&#99999999999999999999;&#xFFFFFFFFFFFF;")).toBe("\uFFFD\uFFFD");
    expect(
      decodeEntities(
        "&comma;&semi;&equals;&period;&lpar;&rpar;&quest;&num;&excl;&commat;&plus;&ast;&lowbar;&dollar;&percnt;" +
          "&lsqb;&lbrack;&rsqb;&rbrack;&lcub;&lbrace;&rcub;&rbrace;&verbar;&vert;&Hat;&grave;&apos;&AMP;&LT;&GT;&QUOT;",
      ),
    ).toBe(",;=.()?#!@+*_$%[[]]{{}}||^`'&<>\"");
    expect(decodeEntities("&period&lpar")).toBe(".(");
  });

  test("ping is a resource (each space-separated URL)", () => {
    expect(extractHtmlUrls(`<a href="#" ping="https://t1.example/p  https://t2.example/q">`).resources).toEqual([
      "https://t1.example/p",
      "https://t2.example/q",
    ]);
  });

  test("srcdoc is decoded and scanned, up to 3 levels deep", () => {
    const enc = (h: string) => h.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const one = `<iframe srcdoc="${enc(`<img src="https://l1.example/a.png"><p style="background:url(https://l1css.example/b.png)">`)}">`;
    expect(extractHtmlUrls(one).resources).toEqual(["https://l1.example/a.png", "https://l1css.example/b.png"]);
    let nested = `<img src="https://l3.example/a.png">`;
    for (let k = 0; k < 3; k++) nested = `<iframe srcdoc="${enc(nested)}">`;
    expect(extractHtmlUrls(nested).resources).toEqual(["https://l3.example/a.png"]);
    expect(extractHtmlUrls(`<iframe srcdoc="${enc(nested)}">`).resources).toEqual([]); // a 4th level is not followed
  });

  test("in XML-family files any *:href is a URL, xml-stylesheet is read, and <!ENTITY is unscannable", () => {
    expect(extractHtmlUrls(`<use foo:href="https://x.example/s.svg#a"/>`, { anyHref: true }).resources).toEqual(["https://x.example/s.svg#a"]);
    expect(extractHtmlUrls(`<use foo:href="https://x.example/s.svg#a"/>`).resources).toEqual([]);
    expect(extractHtmlUrls(`<?xml-stylesheet type="text/xsl" href="https://x.example/t.xsl"?><r/>`).resources).toEqual([
      "https://x.example/t.xsl",
    ]);
    expect(extractHtmlUrls(`<?xml-stylesheet href="https://x.example/never-closed.xsl"`).unscannable).toBe(1);
    expect(extractHtmlUrls(`<!DOCTYPE s [<!ENTITY e SYSTEM "x">]><s/>`).unscannable).toBe(1);
  });

  test("a meta refresh is a redirect", () => {
    expect(extractHtmlUrls(`<meta http-equiv="Refresh" content="0; url='https://x.example/'">`).redirects).toEqual(["https://x.example/"]);
    expect(extractHtmlUrls(`<META HTTP-EQUIV=refresh CONTENT="5;URL=https://y.example">`).redirects).toEqual(["https://y.example"]);
    expect(extractHtmlUrls(`<meta http-equiv="refresh" content="30">`).redirects).toEqual([]);
    expect(extractHtmlUrls(`<meta name="refresh" content="0;url=https://z.example">`).redirects).toEqual([]);
  });

  const EVIL = `<img src="https://evil.example/a.png">`;
  const evil = (html: string) => extractHtmlUrls(html).resources.includes("https://evil.example/a.png");

  test("every candidate tag is parsed on its own, so no context (comment, raw text, foreign content, quote) hides one", () => {
    for (const html of [
      `<script><!--</script><svg><style>${EVIL}`,
      `<math></svg><style>${EVIL}`, // a browser stays in math: the style holds markup
      `<svg><style>${EVIL}</style></svg>`,
      `<svg><p><style>${EVIL}</style>`,
      `<math><mi><style>${EVIL}</style>`,
      `<svg><title>${EVIL}</title></svg>`,
      `<svg><foreignObject><textarea>${EVIL}</textarea></foreignObject></svg>`,
      `<script>var s='<b title="';</script>${EVIL}`,
      `<!-- <a title=" -->${EVIL}`,
      `<!-- ${EVIL} -->`, // inside a comment: reported anyway (a false positive is fine)
      `<!-- never closed ${EVIL}`,
      `<textarea><a title="</textarea>${EVIL}`,
      `<STYLE>/* <a title=" */</sTyLe>${EVIL}`,
      `<title>x <a title="</title >${EVIL}`,
      `<xmp><a title="</xmp><iframe><a title="</iframe><noembed><a "</noembed><noframes><a "</noframes>${EVIL}`,
      `<!x <a title=" >${EVIL}`,
      `<?php <a title=" ?>${EVIL}`,
      `<svg><![CDATA[ > <a title=" ]]>${EVIL}</svg>`,
      `<p title="oops ${EVIL}`,
      `<p title="${EVIL}">`, // inside another tag's quoted value
      `<p title="x" ${EVIL}`,
    ]) {
      expect({ html, found: evil(html) }).toEqual({ html, found: true });
    }
  });

  test("an unterminated quote does not stop later tags from being read", () => {
    const html = `<img src="https://a.example/1.png"><p title="oops"><b title='x><img src=https://b.example/2.png><img src="https://c.example/3.png">`;
    expect(extractHtmlUrls(html).resources).toEqual(["https://a.example/1.png", "https://b.example/2.png", "https://c.example/3.png"]);
  });

  test("a candidate whose quote does not close in its window is re-read quote-blind, up to its first >", () => {
    const r = extractHtmlUrls(`<img title='never closed src="https://q.example/a.png">`);
    expect(r.resources).toContain("https://q.example/a.png");
    expect(r.unscannable).toBe(0);
  });

  test("a long quoted value (a 32 KB data: image) is read to its closing quote: no warning", () => {
    const html = `<img src="data:image/png;base64,${"A".repeat(32 * 1024)}"><img alt="${"a > b ".repeat(4 * 1024)}" src="https://evil.example/a.png"><p>after</p>`;
    expect(extractHtmlUrls(html)).toEqual({
      resources: [`data:image/png;base64,${"A".repeat(32 * 1024)}`, "https://evil.example/a.png"],
      links: [],
      redirects: [],
      unscannable: 0,
    });
  });

  test("more than 16 KiB of tag text outside quoted values is unscannable: a warning, fail closed", async () => {
    const html = `<img ${"a ".repeat(10 * 1024)}src="https://far.example/a.png">`;
    expect(extractHtmlUrls(html).unscannable).toBe(1);
    const sys = new FakeSys().seedFile("/s/index.html", html);
    expect((await scanSite(sys, "/s")).map((f) => `${f.level} ${f.kind} ${f.detail}`)).toEqual([
      "warn unscannable-tag a tag is too long or malformed to check (1 found)",
      "warn external-url-in-text https://far.example/a.png",
    ]);
    expect(extractHtmlUrls(`<img ${"a ".repeat(7 * 1024)}src="https://near.example/a.png">`).resources).toEqual(["https://near.example/a.png"]);
  });


  test("a quote that never closes before the end of the file is not a warning: nothing after it can load", () => {
    const withGt = extractHtmlUrls(`<img src="https://a.example/1.png"><p title="${"x>".repeat(20_000)}`);
    expect(withGt).toEqual({ resources: ["https://a.example/1.png"], links: [], redirects: [], unscannable: 0 });
    expect(extractHtmlUrls(`<p title="${"x".repeat(30_000)}`).unscannable).toBe(0);
    // The quote-blind read of such a tag still reports what it sees, as extra findings.
    expect(extractHtmlUrls(`<img title='x src="https://b.example/2.png">${"y".repeat(30_000)}`).resources).toContain("https://b.example/2.png");
  });

  test("a tag cut off by the end of the file is dropped, as a browser drops it, without a warning", () => {
    expect(extractHtmlUrls(`<p>ok</p><img src=x.png alt=y`)).toEqual({ resources: [], links: [], redirects: [], unscannable: 0 });
  });

  test("results are deduplicated by list, attribute and value", () => {
    expect(extractHtmlUrls(`<img src="a.png"><img src="a.png"><script>'${EVIL}'</script><img srcset="a.png 1x">`)).toEqual({
      resources: ["a.png", "https://evil.example/a.png", "a.png"], // src and srcset are different attributes
      links: [],
      redirects: [],
      unscannable: 0,
    });
    expect(extractHtmlUrls(`<img src="x.png" poster="x.png">`).resources).toEqual(["x.png", "x.png"]);
  });

  test("an ordinary 4 MB page with inline scripts and SVG is fully scanned: no unscannable tags", () => {
    const block = `<div class="card"><h2 id="t">Title</h2><p>Some <b>text</b> &amp; <a href="post.html">a link</a>.</p>
<svg viewBox="0 0 24 24"><path d="M12 2L2 7l10 5 10-5-10-5z"/></svg>
<script>for (let i = 0; i<n.length; i++) { if (a<b && c > d) x(i); }</script></div>\n`;
    const html = `${block.repeat(Math.floor((4 * 1024 * 1024) / block.length))}${EVIL}`;
    const started = performance.now();
    const r = extractHtmlUrls(html);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(r.unscannable).toBe(0);
    expect(r.resources).toEqual(["https://evil.example/a.png"]);
  });

  test("5 MB of adversarial input is linear (a window per candidate and a global step budget)", () => {
    const time = (f: () => void) => {
      const started = performance.now();
      f();
      return performance.now() - started;
    };
    let total = 0;
    total += time(() => expect(extractHtmlUrls('<a title="'.repeat(500_000)).unscannable).toBe(0)); // no ">" anywhere: nothing can load
    total += time(() => expect(extractHtmlUrls(`${'<a title="'.repeat(500_000)}>`).unscannable).toBeGreaterThan(0));
    // Every ">" is inside quotes for every candidate: the budget stops the scan, with a warning.
    total += time(() => {
      const r = extractHtmlUrls(`${'<a x=">"'.repeat(600_000)}"${EVIL}`);
      expect(r.resources.includes("https://evil.example/a.png") || r.unscannable > 0).toBe(true);
    });
    total += time(() => expect(evil(`<script>${'<a title="x" '.repeat(400_000)}${EVIL}`)).toBe(true));
    total += time(() => expect(evil(`${"<!---->".repeat(500_000)}${EVIL}`)).toBe(true));
    total += time(() => {
      const r = extractHtmlUrls(`${"<a b ".repeat(1_000_000)}${EVIL}`);
      expect(r.resources.includes("https://evil.example/a.png") || r.unscannable > 0).toBe(true);
    });
    total += time(() => expect(evil(`${"<a b>".repeat(1_000_000)}${EVIL}`)).toBe(true));
    total += time(() => {
      const r = extractHtmlUrls(`${"<a<a<a<a".repeat(600_000)}>${EVIL}`); // overlapping names exhaust the budget
      expect(r.resources.includes("https://evil.example/a.png") || r.unscannable > 0).toBe(true);
    });
    expect(total).toBeLessThan(2000);
  });

  test("style content is still checked by the CSS and tracker scans of the whole page", async () => {
    const sys = new FakeSys().seedFile("/s/index.html", `<style>@import "https://f.example/x.css"; .a{background:url(//c.example/b.png)}</style><script>gtag('js')</script>`);
    expect((await scanSite(sys, "/s")).map((f) => `${f.kind} ${f.detail}`)).toEqual([
      "tracker gtag()",
      "external-resource https://f.example/x.css",
      "external-resource //c.example/b.png",
    ]);
  });

  test("many short candidates before a real tag are fast (found, or a warning when the budget runs out)", () => {
    const html = `${'<a"x"'.repeat(1_000_000)}><img src="https://late.example/b.png">`;
    const started = performance.now();
    const r = extractHtmlUrls(html);
    expect(r.resources.includes("https://late.example/b.png") || r.unscannable > 0).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("no regex backtracks quadratically", () => {
  const fast = (f: () => unknown) => {
    const started = performance.now();
    const r = f();
    expect(performance.now() - started).toBeLessThan(1000);
    return r;
  };
  test('5 MB of url(" still finds a later url()', () => {
    expect(fast(() => extractCssUrls(`${'url("'.repeat(1_000_000)}\n.a { background: url(https://x/a.png) }`))).toContain("https://x/a.png");
  });
  test("url( followed by 5 MB of spaces, and by unclosed unquoted values", () => {
    expect(fast(() => extractCssUrls(`url(${" ".repeat(5_000_000)}x url(https://x/b.png)`))).toEqual(["https://x/b.png"]);
    expect(fast(() => extractCssUrls("url(a ".repeat(800_000)))).toEqual([]);
  });
  test("@import with long runs of spaces or unclosed quotes", () => {
    expect(fast(() => extractCssUrls(`@import${" ".repeat(5_000_000)}x`))).toEqual([]);
    fast(() => extractCssUrls(`${'@import "'.repeat(500_000)}`)); // each quote closes at the next import: only speed matters
  });
  test("isExternalUrl on a 5 MB value with long runs of spaces and control characters", () => {
    expect(fast(() => isExternalUrl(`x${" \x01".repeat(2_500_000)}x`))).toBe(false);
    expect(fast(() => isExternalUrl(`${" \x01".repeat(2_500_000)}https://x.example${" ".repeat(1000)}`))).toBe(true);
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

  test("WebP, TIFF and HEIC photos are checked for location data too", async () => {
    const sys = new FakeSys()
      .seedFile("/s/a.webp", webp(riffChunk("EXIF", tiff({ gps: "latlon" }))))
      .seedFile("/s/b.tif", tiff({ gps: "latlon" }))
      .seedFile("/s/c.heic", isobmff("heic", tiff({ gps: "latlon" })))
      .seedFile("/s/d.avif", isobmff("avif"))
      .seedFile("/s/e.webp", webp())
      .seedFile("/s/f.webp", Uint8Array.from([1, 2, 3]));
    expect(summary(await scanSite(sys, "/s"))).toEqual([
      "warn gps a.webp",
      "warn gps b.tif",
      "warn gps c.heic",
      "info image-unreadable f.webp",
    ]);
  });

  test("an image too large to check is a warning that says what to do", async () => {
    const sys = new FakeSys().seedFile("/s/huge.jpg", new Uint8Array(MAX_IMAGE_BYTES + 1));
    const fs = await scanSite(sys, "/s");
    expect(summary(fs)).toEqual(["warn too-large huge.jpg"]);
    expect(fs[0]!.detail).toBe(FINDING_TEXT.imageTooLarge);
    expect(FINDING_TEXT.imageTooLarge).toContain("too large to check for location data");
    expect(FINDING_TEXT.imageTooLarge).toMatch(/metadata/);
    expect(FINDING_TEXT.imageTooLarge).toMatch(/smaller/);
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

const utf16le = (t: string) => new Uint8Array([0xff, 0xfe, ...Buffer.from(t, "utf16le")]);
const utf16be = (t: string) => {
  const le = Buffer.from(t, "utf16le");
  const be = new Uint8Array(le.length + 2);
  be.set([0xfe, 0xff]);
  for (let k = 0; k < le.length; k += 2) {
    be[k + 2] = le[k + 1]!;
    be[k + 3] = le[k]!;
  }
  return be;
};

describe("file handling", () => {
  test("UTF-16 files with a byte order mark are decoded (LE and BE; HTML, CSS and JS)", async () => {
    const sys = new FakeSys()
      .seedFile("/s/a.html", utf16le(`<img src="https://le.example/a.png">`))
      .seedFile("/s/b.html", utf16be(`<img src="https://be.example/b.png">`))
      .seedFile("/s/c.css", utf16be(`.x{background:url(https://css.example/c.png)}`))
      .seedFile("/s/d.js", utf16le(`gtag('js')`));
    expect((await scanSite(sys, "/s")).map((f) => `${f.kind} ${f.file} ${f.detail}`)).toEqual([
      "external-resource a.html https://le.example/a.png",
      "external-resource b.html https://be.example/b.png",
      "external-resource c.css https://css.example/c.png",
      "tracker d.js gtag()",
    ]);
  });

  test("a page, stylesheet or script too large to scan is a warning", async () => {
    const sys = new FakeSys().seedFile("/s/big.html", new Uint8Array(5 * 1024 * 1024 + 1)).seedFile("/s/big.js", new Uint8Array(5 * 1024 * 1024 + 1));
    expect(summary(await scanSite(sys, "/s"))).toEqual(["warn too-large big.html", "warn too-large big.js"]);
  });

  test("entities inside style attributes are decoded before the CSS check", async () => {
    const sys = new FakeSys().seedFile("/s/index.html", `<p style="background:url(&quot;https://evil.example/x.png&quot;)">x</p>`);
    expect((await scanSite(sys, "/s")).map((f) => `${f.level} ${f.kind} ${f.detail}`)).toEqual([
      "warn external-resource https://evil.example/x.png",
    ]);
  });

  test("shtml, xml, xsl and mml are scanned as markup; svg and xml read any *:href", async () => {
    const sys = new FakeSys()
      .seedFile("/s/a.shtml", `<img src="https://a.example/1.png">`)
      .seedFile("/s/b.xml", `<?xml-stylesheet href="https://b.example/s.xsl"?><doc/>`)
      .seedFile("/s/c.xsl", `<x:link x:href="https://c.example/3"/>`)
      .seedFile("/s/d.mml", `<math><mi><img src="https://d.example/4.png"></mi></math>`)
      .seedFile("/s/e.svg", `<svg><use q:href="https://e.example/s.svg#i"/></svg>`)
      .seedFile("/s/f.svg", `<!DOCTYPE svg [<!ENTITY a "b">]><svg/>`);
    expect((await scanSite(sys, "/s")).map((f) => `${f.kind} ${f.file}`)).toEqual([
      "external-resource a.shtml",
      "external-resource b.xml",
      "external-resource c.xsl",
      "external-resource d.mml",
      "external-resource e.svg",
      "unscannable-tag f.svg",
    ]);
  });
});

describe("backstop sweep: outside addresses anywhere in the text", () => {
  const sweep = async (files: Record<string, string>) => {
    const sys = new FakeSys();
    for (const [rel, text] of Object.entries(files)) sys.seedFile(`/s/${rel}`, text);
    return (await scanSite(sys, "/s")).filter((f) => f.kind === "external-url-in-text").map((f) => `${f.file} ${f.detail}`);
  };

  test("CSS escapes, image-set() and an escaped url( are caught", async () => {
    expect(await sweep({ "a.css": `.a{background:url(\\68ttps://evil.example/a.png)}` })).toEqual(["a.css https://evil.example/a.png"]);
    expect(await sweep({ "b.css": `.b{background-image:image-set("https://evil.example/x.png" 1x)}` })).toEqual([
      "b.css https://evil.example/x.png",
    ]);
    expect(await sweep({ "c.css": `.c{background:u\\72l(https://evil.example/c.png)}` })).toEqual(["c.css https://evil.example/c.png"]);
  });

  test("URLs in JavaScript are caught (closes gap M7)", async () => {
    expect(await sweep({ "app.js": `fetch("https://evil.example/api?x=1"); const img = "\\\\cdn.example\\p.png";` })).toEqual([
      "app.js https://evil.example/api?x=1",
      "app.js \\\\cdn.example\\p.png",
    ]);
  });

  test("an entity-split scheme the structured scan misses is caught", async () => {
    expect(await sweep({ "index.html": `<div data-x="ht&#116;ps://evil.example/d">x</div>` })).toEqual(["index.html https://evil.example/d"]);
  });

  test("URLs the structured scan already reported, links included, give no sweep warning", async () => {
    const page = `<a href=https://example.com/a>a</a> <a href="https://example.org/b?x=1&amp;y=2">b</a>
<img src="https://cdn.example/i.png?v=2"><p style="background:url(//bg.example/b.png)">t</p><a href="https&#58;//enc.example/e">e</a>`;
    expect(await sweep({ "index.html": page })).toEqual([]);
  });

  test("comments, local paths and non-hosts are not URLs", () => {
    expect(findTextUrls(`// a comment\nconst re = /\\n/; x = "a\\\\b"; y = "//"; z = "///"; file:///etc/x  /local/path  ../up`)).toEqual([]);
    expect(findTextUrls(`see https:///evil.example/x and user@ //u:p@host.example:8080/q`)).toEqual([
      "https:///evil.example/x", // as written; a browser reads it as https://evil.example/x
      "//u:p@host.example:8080/q",
    ]);
  });

  test("a 5 MB page full of distinct addresses, entities or escapes is swept quickly, with a cap", async () => {
    let k = 0;
    const many = Array.from({ length: 400_000 }, () => `//a${k++}.bc `).join("");
    const started = performance.now();
    for (const text of [many, "&#47;".repeat(1_000_000), "\\2f ".repeat(1_250_000)]) {
      const sys = new FakeSys().seedFile("/s/index.html", text);
      const fs = await scanSite(sys, "/s");
      if (text === many) expect(fs.at(-1)?.detail).toBe("more than 20000 addresses; not all were checked");
    }
    expect(performance.now() - started).toBeLessThan(3000);
  });

  test("cssUnescape decodes hex escapes (with an optional space) and escaped characters", () => {
    expect(cssUnescape("\\68 ttps\\3a//a\\.b \\110000x")).toBe("https://a.b \uFFFDx");
  });

  test("5 MB inputs stay linear", () => {
    const started = performance.now();
    for (const t of ["//a.b".repeat(1_000_000), "\\\\x.y".repeat(1_000_000), "/".repeat(5_000_000), "https:".repeat(800_000), `${"a".repeat(5_000_000)}://x.y`, "//a.b/".repeat(800_000) + " "]) {
      findTextUrls(t);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("redirects and encoded URLs in pages", () => {
  test("an external meta refresh is a warning; encoded and backslashed resources are found", async () => {
    const sys = new FakeSys().seedFile(
      "/s/index.html",
      `<meta http-equiv="refresh" content="0;url=https://away.example/"><img alt="a > b" src="https://cdn.example/a.png">
<img/src="https&#58;//x.example/b.png"><img src="&#x2F;&#x2F;host.example/c.png"><img src="\\\\host.example/d.png">
<meta http-equiv="refresh" content="0;url=other.html">`,
    );
    const fs = await scanSite(sys, "/s");
    expect(fs.map((f) => `${f.level} ${f.kind} ${f.detail}`)).toEqual([
      "warn external-resource https://cdn.example/a.png",
      "warn external-resource https://x.example/b.png",
      "warn external-resource //host.example/c.png",
      "warn external-resource \\\\host.example/d.png",
      "warn external-redirect https://away.example/",
    ]);
    expect(formatFindings(fs.slice(-1))).toBe(
      "  ! index.html: https://away.example/ (sends visitors off the Anyone network without a click)",
    );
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

  test("every warning says why: an outside resource and a tracker carry a short reason", () => {
    const text = formatFindings([
      { level: "warn", kind: "external-resource", file: "index.html", detail: "https://www.googletagmanager.com/gtag/js" },
      { level: "warn", kind: "tracker", file: "index.html", detail: "googletagmanager.com" },
      { level: "warn", kind: "tracker", file: "index.html", detail: "gtag()" },
    ]);
    expect(text.split("\n")).toEqual([
      "  ! index.html: https://www.googletagmanager.com/gtag/js (loads from outside the Anyone network)",
      "  ! index.html: googletagmanager.com (known tracker)",
      "  ! index.html: gtag() (known tracker)",
    ]);
  });
});

/** A minimal ustar archive: one header per name (no data), then two zero blocks. */
function ustar(names: string[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const name of names) {
    const h = new Uint8Array(512);
    h.set(new TextEncoder().encode(name), 0);
    h.set(new TextEncoder().encode("00000000000\0"), 124); // size 0
    h.set(new TextEncoder().encode("ustar\0"), 257);
    blocks.push(h);
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.length * 512 + 512);
  blocks.forEach((b, i) => out.set(b, i * 512));
  return out;
}

describe("private files and key files (Phase 5a review, I2)", () => {
  const keyBytes = (kind: "secret" | "public") => {
    const head = new TextEncoder().encode(`== ed25519v1-${kind}: type0 ==\0\0\0`);
    const out = new Uint8Array(head.length + 64);
    out.set(head);
    return out;
  };

  test("a hidden-service key file (by content or by name) is a secret-key finding that blocks", async () => {
    const sys = new FakeSys()
      .seedFile("/s/index.html", "x")
      .seedFile("/s/backup.bin", keyBytes("secret"))
      .seedFile("/s/pub", keyBytes("public"))
      .seedFile("/s/old/hs_ed25519_secret_key", "anything");
    const f = await scanSite(sys, "/s");
    expect(f.filter((x) => x.kind === "secret-key").map((x) => [x.level, x.file])).toEqual([
      ["warn", "backup.bin"],
      ["warn", "old/hs_ed25519_secret_key"],
      ["warn", "pub"],
    ]);
  });

  test("a tar holding a hidden-service key is a secret-key finding; another tar is not", async () => {
    const sys = new FakeSys()
      .seedFile("/s/keys.tar", ustar(["anyone-site/", "anyone-site/hostname", "anyone-site/hs_ed25519_secret_key"]))
      .seedFile("/s/photos.tar", ustar(["a.jpg", "b.jpg"]));
    const f = await scanSite(sys, "/s");
    expect(f.filter((x) => x.kind === "secret-key").map((x) => x.file)).toEqual(["keys.tar"]);
  });

  test("a key tar with another extension, under the small-file cap, is found too", async () => {
    const sys = new FakeSys().seedFile("/s/notes.txt", ustar(["x/hs_ed25519_secret_key"]));
    expect((await scanSite(sys, "/s")).map((x) => x.kind)).toContain("secret-key");
  });

  test("a file that is not world-readable is a warning: publishing makes it public", async () => {
    const sys = new FakeSys().seedFile("/s/index.html", "x").seedFile("/s/diary.txt", "private", 0o600).seedFile("/s/g.txt", "x", 0o640);
    const f = await scanSite(sys, "/s");
    expect(f.filter((x) => x.kind === "private-file")).toEqual([
      { level: "warn", kind: "private-file", file: "diary.txt", detail: "this file is private on disk (mode 600); publishing makes it public" },
      { level: "warn", kind: "private-file", file: "g.txt", detail: "this file is private on disk (mode 640); publishing makes it public" },
    ]);
  });
});

describe("compressed and other key containers (Phase 5b, item 0)", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const keyFile = () => {
    const out = new Uint8Array(96);
    out.set(enc("== ed25519v1-secret: type0 ==\0\0\0"));
    return out;
  };
  /** One tar member: a header (name, typeflag, size) and its data, padded to 512. */
  const member = (name: string, typeflag: string, data: Uint8Array) => {
    const h = new Uint8Array(512);
    h.set(enc(name), 0);
    h.set(enc(`${data.length.toString(8).padStart(11, "0")}\0`), 124);
    h[156] = typeflag.charCodeAt(0);
    h.set(enc("ustar\0"), 257);
    const body = new Uint8Array(Math.ceil(data.length / 512) * 512);
    body.set(data);
    return [h, body];
  };
  const tar = (parts: Uint8Array[]) => {
    const all = [...parts, new Uint8Array(1024)];
    const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of all) (out.set(p, at), (at += p.length));
    return out;
  };

  test("a gzipped key tar is refused, whatever its name", async () => {
    const t = tar(member("anyone-site/hs_ed25519_secret_key", "0", keyFile()));
    const sys = new FakeSys().seedFile("/s/keys.tar.gz", gzipSync(t)).seedFile("/s/innocent.dat", gzipSync(t));
    const f = await scanSite(sys, "/s");
    expect(f.filter((x) => x.kind === "secret-key").map((x) => x.file)).toEqual(["innocent.dat", "keys.tar.gz"]);
  });

  test("a gzipped tar without keys is fine", async () => {
    const sys = new FakeSys().seedFile("/s/photos.tar.gz", gzipSync(tar(member("a.jpg", "0", enc("jpeg bytes")))));
    expect(await scanSite(sys, "/s")).toEqual([]);
  });

  test("a gzip bomb, or corrupt gzip data, is a warning (never clean), quickly", async () => {
    const sys = new FakeSys().seedFile("/s/bomb.tar.gz", gzipSync(new Uint8Array(200 << 20))).seedFile("/s/bad.gz", new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3, 4, 5, 6, 7, 8]));
    const t0 = performance.now();
    const f = await scanSite(sys, "/s");
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(f).toEqual([
      { level: "warn", kind: "archive-unchecked", file: "bad.gz", detail: "could not check this archive for keys" },
      { level: "warn", kind: "archive-unchecked", file: "bomb.tar.gz", detail: "could not check this archive for keys" },
    ]);
  });

  test("a key anywhere in the bytes: pax-header tar, key at an offset", async () => {
    const pax = tar([
      ...member("PaxHeader/k", "x", enc("51 path=anyone-site/hs_ed25519_secret_key_long_name\n")),
      ...member("anyone-site/hs_ed25519_sec", "0", keyFile()),
    ]);
    const shifted = new Uint8Array(200);
    shifted.set(keyFile(), 37);
    const sys = new FakeSys().seedFile("/s/a.tar", pax).seedFile("/s/b.bin", shifted).seedFile("/s/c.txt", "not a key");
    expect((await scanSite(sys, "/s")).map((x) => [x.kind, x.file])).toEqual([
      ["secret-key", "a.tar"],
      ["secret-key", "b.bin"],
    ]);
  });
});

describe("Phase 5b review: gzip limits and the exact key header", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const KEY_HEADER = enc("== ed25519v1-secret: type0 ==\0\0\0");

  test("a large gzip whose key is past the inflated prefix is unchecked, not clean (B4)", async () => {
    const big = new Uint8Array(2 << 20);
    crypto.getRandomValues(big.subarray(0, 65536));
    for (let i = 65536; i < big.length; i += 65536) big.set(big.subarray(0, 65536), i); // random-looking, barely compressible
    for (let i = 0; i < big.length; i += 4096) big[i] = i & 0xff;
    big.set(KEY_HEADER, big.length - 200);
    const gz = gzipSync(big, { level: 0 }); // stored: over GUNZIP_HEAD of input
    expect(gz.length).toBeGreaterThan(256 * 1024);
    const sys = new FakeSys().seedFile("/s/site-backup.tar.gz", gz);
    expect((await scanSite(sys, "/s")).map((f) => [f.level, f.kind])).toEqual([["warn", "archive-unchecked"]]);
  });

  test("an archive over the 5 MiB read cap is unchecked (B4)", async () => {
    const sys = new FakeSys().seedFile("/s/media.tar", new Uint8Array(5 * 1024 * 1024 + 1)).seedFile("/s/x.tgz", new Uint8Array(6 << 20));
    expect((await scanSite(sys, "/s")).map((f) => [f.kind, f.file])).toEqual([
      ["archive-unchecked", "media.tar"],
      ["archive-unchecked", "x.tgz"],
    ]);
  });

  test("the gzip work per scan is capped at 32 MiB of output; later archives are unchecked (B8)", async () => {
    const one = gzipSync(new Uint8Array((1 << 20) - 4096)); // just under the 1 MiB per-file cap, about 1 KiB compressed
    const sys = new FakeSys();
    for (let i = 0; i < 40; i++) sys.seedFile(`/s/a${String(i).padStart(2, "0")}.gz`, one);
    const f = await scanSite(sys, "/s");
    const unchecked = f.filter((x) => x.kind === "archive-unchecked").map((x) => x.file);
    expect(unchecked.length).toBe(8);
    expect(unchecked[0]).toBe("a32.gz");
  });

  test("text that only mentions the key header is not a key (B7)", async () => {
    const sys = new FakeSys().seedFile("/s/notes.txt", "anon key files start with == ed25519v1-secret: type0 == and then 64 bytes");
    expect(await scanSite(sys, "/s")).toEqual([]);
  });
});
