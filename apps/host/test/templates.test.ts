import { describe, expect, test } from "bun:test";
import { PATHS } from "../src/paths";
import { escapeHtml, renderTemplate, TEMPLATE_CSP, TEMPLATE_NAMES, TemplateError, writeTemplate } from "../src/site/templates";
import { FakeSys } from "./helpers/fake-sys";

describe("templates", () => {
  test("there are exactly three", () => {
    expect([...TEMPLATE_NAMES]).toEqual(["personal", "blog", "links"]);
  });

  for (const name of TEMPLATE_NAMES) {
    describe(name, () => {
      const files = renderTemplate(name, "My site");
      test("has index.html and style.css", () => {
        expect(Object.keys(files)).toContain("index.html");
        expect(Object.keys(files)).toContain("style.css");
      });
      test("no external resources, no scripts, no web fonts", () => {
        for (const text of Object.values(files)) {
          expect(text).not.toMatch(/https?:/i);
          expect(text).not.toMatch(/(src|href)\s*=\s*["']?\/\//i);
          expect(text).not.toMatch(/<script/i);
          expect(text).not.toMatch(/@import|@font-face/i);
        }
      });
      test("every page has the CSP meta tag and the title", () => {
        for (const [path, text] of Object.entries(files)) {
          if (!path.endsWith(".html")) continue;
          expect(text).toContain(`<meta http-equiv="Content-Security-Policy" content="${TEMPLATE_CSP}">`);
          expect(text).toMatch(/<title>[^<]*My site<\/title>/);
        }
      });
    });
  }

  test("the CSP allows only this site's own styles and images", () => {
    expect(TEMPLATE_CSP).toBe("default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'");
  });

  test("the title is HTML-escaped", () => {
    expect(escapeHtml(`<b>"A" & 'B'</b>`)).toBe("&lt;b&gt;&quot;A&quot; &amp; &#39;B&#39;&lt;/b&gt;");
    expect(renderTemplate("personal", "<x>")["index.html"]).toContain("<title>&lt;x&gt;</title>");
  });

  test("the blog post links its stylesheet from one folder up", () => {
    expect(renderTemplate("blog", "B")["posts/hello.html"]).toContain('<link rel="stylesheet" href="../style.css">');
  });
});

describe("writeTemplate", () => {
  test("writes files 0644 in folders 0755", async () => {
    const sys = new FakeSys();
    await writeTemplate(sys, "blog", "Blog", PATHS.siteSource);
    expect(sys.text(`${PATHS.siteSource}/index.html`)).toContain("<title>Blog</title>");
    expect((await sys.stat(`${PATHS.siteSource}/posts/hello.html`))?.mode).toBe(0o644);
    expect((await sys.stat(`${PATHS.siteSource}/posts`))?.mode).toBe(0o755);
  });
  test("an existing empty folder is fine", async () => {
    const sys = new FakeSys().seedDir(PATHS.siteSource);
    await writeTemplate(sys, "links", "L", PATHS.siteSource);
    expect(await sys.exists(`${PATHS.siteSource}/index.html`)).toBe(true);
  });
  test("never overwrites a folder that has files", async () => {
    const sys = new FakeSys().seedFile(`${PATHS.siteSource}/index.html`, "mine");
    await expect(writeTemplate(sys, "personal", "P", PATHS.siteSource)).rejects.toThrow(TemplateError);
    expect(sys.text(`${PATHS.siteSource}/index.html`)).toBe("mine");
  });
});
