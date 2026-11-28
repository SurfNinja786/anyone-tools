import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { escapeHtml, renderHtml, renderJson, sweepTempFiles, writeAtomic, type PageModel } from "../src/render";

const model: PageModel = {
  generatedAt: Date.UTC(2026, 10, 27, 12, 0, 0),
  listPublished: Date.UTC(2026, 10, 27, 11, 55, 0),
  checkerState: "ok",
  offlineSince: null,
  lastRoundAt: Date.UTC(2026, 10, 27, 11, 59, 30),
  sites: [
    {
      domain: "good.anyone",
      address: "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone",
      removed: false,
      stats: { up: true, lastCheck: Date.UTC(2026, 10, 27, 11, 59), ms: 812, httpStatus: 200, uptime24h: 1, uptime7d: 0.987, bars: [null, null, null, null, 1, 0.9, 1] },
    },
    {
      domain: "<script>alert(1)</script>.anyone",
      address: "x.anyone",
      removed: true,
      stats: { up: false, lastCheck: null, ms: null, httpStatus: null, uptime24h: null, uptime7d: null, bars: [null, null, null, null, null, null, null] },
    },
  ],
};

describe("render", () => {
  test("footer says checks run about every 5 minutes", () => {
    expect(renderHtml(model)).toContain("about every 5 minutes");
  });

  test("escapeHtml", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });

  test("json shape", () => {
    const j = JSON.parse(renderJson(model));
    expect(j.generated_at).toBe("2026-11-27T12:00:00.000Z");
    expect(j.checker_state).toBe("ok");
    expect(j.last_round_at).toBe("2026-11-27T11:59:30.000Z");
    expect(JSON.parse(renderJson({ ...model, lastRoundAt: null })).last_round_at).toBeNull();
    expect(j.sites[0]).toEqual({
      domain: "good.anyone",
      address: "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone",
      up: true,
      last_check: "2026-11-27T11:59:00.000Z",
      ms: 812,
      http_status: 200,
      uptime_24h: 1,
      uptime_7d: 0.987,
      bars: [null, null, null, null, 1, 0.9, 1],
      removed: false,
    });
  });

  test("html escapes hostile names and has no script", () => {
    const html = renderHtml(model);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;.anyone");
    expect(html).toContain("good.anyone");
    expect(html).toContain("98.7%");
    expect(html).toContain("812 ms");
  });

  test("a domain that fails DOMAIN_PATTERN renders as plain escaped text, not a link", () => {
    const hostile = `x" onmouseover="alert(1)`;
    const html = renderHtml({
      ...model,
      sites: [{ ...model.sites[0]!, domain: hostile }],
    });
    const tbody = html.slice(html.indexOf("<tbody>"), html.indexOf("</tbody>"));
    expect(html).not.toContain(`onmouseover="`);
    expect(tbody).not.toContain("<a");
    expect(tbody).toContain(escapeHtml(hostile));
  });

  test("a valid domain still renders as a link", () => {
    expect(renderHtml(model)).toContain(`<a href="http://good.anyone/">good.anyone</a>`);
  });

  test("html shows offline banner", () => {
    const html = renderHtml({ ...model, checkerState: "offline", offlineSince: Date.UTC(2026, 10, 27, 10, 0) });
    expect(html).toContain("Checker offline since 2026-11-27 10:00 UTC");
  });

  test("percentages never round up to 100%", () => {
    const html = renderHtml({
      ...model,
      sites: [{ ...model.sites[0]!, stats: { ...model.sites[0]!.stats, uptime24h: 0.9996, uptime7d: 1 } }],
    });
    expect(html).toContain("<td>99.9%</td>");
    expect(html).not.toContain("100.0%");
    expect(html).toContain("<td>100%</td>");
  });

  test("html has a restrictive Content-Security-Policy", () => {
    expect(renderHtml(model)).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`,
    );
  });

  test("concurrent writeAtomic calls for one name all resolve and leave no temp files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "status-"));
    const inputs = Array.from({ length: 10 }, (_, i) => `content-${i}-${"x".repeat(10_000)}`);
    await Promise.all(inputs.map((c) => writeAtomic(dir, "status.json", c)));
    expect(inputs).toContain(await readFile(join(dir, "status.json"), "utf8"));
    expect(await readdir(dir)).toEqual(["status.json"]);
  });

  test.skipIf(process.getuid?.() === 0)("writeAtomic into a read-only dir rejects and leaves no temp file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "status-"));
    await chmod(dir, 0o500);
    try {
      await expect(writeAtomic(dir, "status.json", "{}")).rejects.toThrow();
    } finally {
      await chmod(dir, 0o700);
    }
    expect(await readdir(dir)).toEqual([]);
  });

  test("writeAtomic removes its temp file when the rename fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "status-"));
    // A non-empty directory at the target name makes rename() fail after the temp file is written.
    await mkdir(join(dir, "status.json"));
    await writeFile(join(dir, "status.json", "keep"), "x");
    await expect(writeAtomic(dir, "status.json", "{}")).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["status.json"]);
  });

  test("writeAtomic writes file and leaves no temp files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "status-"));
    await writeAtomic(dir, "status.json", "{}");
    expect(await readFile(join(dir, "status.json"), "utf8")).toBe("{}");
    expect(await readdir(dir)).toEqual(["status.json"]);
  });

  test("sweepTempFiles removes leftover .*.tmp files and keeps everything else", async () => {
    const dir = await mkdtemp(join(tmpdir(), "status-sweep-"));
    const keep = ["status.json", "index.html", "notes.tmp", ".hidden"];
    const junk = [".status.json.123.abc.tmp", ".index.html.9.x.tmp"];
    for (const n of [...keep, ...junk]) await writeFile(join(dir, n), "x");
    await mkdir(join(dir, ".dir.tmp"));
    expect(await sweepTempFiles(dir)).toBe(2);
    expect((await readdir(dir)).sort()).toEqual([...keep, ".dir.tmp"].sort());
  });

  test("sweepTempFiles on a missing dir is a no-op", async () => {
    expect(await sweepTempFiles(join(tmpdir(), `status-missing-${crypto.randomUUID()}`))).toBe(0);
  });
});
