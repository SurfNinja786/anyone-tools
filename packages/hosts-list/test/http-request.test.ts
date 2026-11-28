import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { httpGet, httpRequest, MAX_REQUEST_BODY_BYTES, type Dial } from "../src/http";

let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const echo = JSON.stringify({
        method: req.method,
        url: req.url,
        length: req.headers["content-length"] ?? null,
        type: req.headers["content-type"] ?? null,
        title: req.headers["title"] ?? null,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(echo)) });
      res.end(echo);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

const direct: Dial = () =>
  new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });

let dials = 0;
const counting: Dial = (h, p, t) => {
  dials++;
  return direct(h, p, t);
};

describe("httpRequest", () => {
  test("POST sends the body with Content-Length and a text content type", async () => {
    const r = await httpRequest(direct, "x.anyone", "/topic", {
      method: "POST",
      body: "site down ✓",
      headers: { Title: "anyone-host" },
      timeoutMs: 2000,
      readBody: true,
    });
    expect(r.status).toBe(200);
    const echo = JSON.parse(r.body);
    expect(echo.method).toBe("POST");
    expect(echo.url).toBe("/topic");
    expect(echo.body).toBe("site down ✓");
    expect(echo.length).toBe(String(Buffer.byteLength("site down ✓")));
    expect(echo.type).toBe("text/plain; charset=utf-8");
    expect(echo.title).toBe("anyone-host");
  });

  test("POST with an empty body sends Content-Length 0", async () => {
    const r = await httpRequest(direct, "x.anyone", "/t", { method: "POST", timeoutMs: 2000, readBody: true });
    expect(JSON.parse(r.body).length).toBe("0");
  });

  test("GET through httpRequest and httpGet behave the same", async () => {
    const a = await httpRequest(direct, "x.anyone", "/g", { timeoutMs: 2000, readBody: true });
    const b = await httpGet(direct, "x.anyone", "/g", { timeoutMs: 2000, readBody: true });
    expect(JSON.parse(a.body).method).toBe("GET");
    expect(JSON.parse(a.body).length).toBeNull();
    expect(a.body).toBe(b.body);
  });

  test("a content-type header replaces the default", async () => {
    const r = await httpRequest(direct, "x.anyone", "/t", {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json" },
      timeoutMs: 2000,
      readBody: true,
    });
    expect(JSON.parse(r.body).type).toBe("application/json");
  });

  describe("refuses bad input before dialing", () => {
    const cases: [string, Parameters<typeof httpRequest>[3]][] = [
      ["a body on GET", { method: "GET", body: "x", timeoutMs: 1000, readBody: false }],
      ["an oversized body", { method: "POST", body: "x".repeat(MAX_REQUEST_BODY_BYTES + 1), timeoutMs: 1000, readBody: false }],
      ["a multibyte body over the byte cap", { method: "POST", body: "é".repeat(MAX_REQUEST_BODY_BYTES / 2 + 1), timeoutMs: 1000, readBody: false }],
      ["an unsupported method", { method: "DELETE" as "GET", timeoutMs: 1000, readBody: false }],
      ["a header name with a space", { headers: { "Bad Name": "x" }, timeoutMs: 1000, readBody: false }],
      ["a header name with a colon", { headers: { "X:Y": "x" }, timeoutMs: 1000, readBody: false }],
      ["a header value with CRLF", { headers: { Title: "a\r\nInjected: 1" }, timeoutMs: 1000, readBody: false }],
      ["a header value with a control char", { headers: { Title: "a\x00b" }, timeoutMs: 1000, readBody: false }],
      ["a header value over 512 chars", { headers: { Title: "x".repeat(513) }, timeoutMs: 1000, readBody: false }],
      ["a reserved header (Host)", { headers: { host: "evil.anyone" }, timeoutMs: 1000, readBody: false }],
      ["a reserved header (Content-Length)", { headers: { "Content-Length": "5" }, timeoutMs: 1000, readBody: false }],
      ["a reserved header (Transfer-Encoding)", { headers: { "transfer-encoding": "chunked" }, timeoutMs: 1000, readBody: false }],
      ["a header name repeated in another case", { headers: { Title: "a", title: "b" }, timeoutMs: 1000, readBody: false }],
      ["Content-Type twice", { method: "POST", headers: { "Content-Type": "a/b", "content-type": "c/d" }, timeoutMs: 1000, readBody: false }],
      ["too many headers", { headers: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`X-H${i}`, "v"])), timeoutMs: 1000, readBody: false }],
    ];
    for (const [name, opts] of cases) {
      test(name, async () => {
        dials = 0;
        await expect(httpRequest(counting, "x.anyone", "/t", opts)).rejects.toThrow();
        expect(dials).toBe(0);
      });
    }
  });

  test("host and path checks still apply", async () => {
    await expect(httpRequest(direct, "x.anyone\r\nX: y", "/", { timeoutMs: 1000, readBody: false })).rejects.toThrow(/invalid host/);
    await expect(httpRequest(direct, "x.anyone", "/a b", { method: "POST", timeoutMs: 1000, readBody: false })).rejects.toThrow(/invalid path/);
  });
});

describe("exact request bytes", () => {
  let raw: net.Server;
  let rawPort = 0;
  const seen: string[] = [];

  beforeAll(async () => {
    raw = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on("data", (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const m = /Content-Length: (\d+)/.exec(buf.subarray(0, end).toString("latin1"));
        if (buf.length < end + 4 + Number(m?.[1] ?? 0)) return;
        seen.push(buf.toString("latin1"));
        sock.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
      });
    });
    await new Promise<void>((r) => raw.listen(0, "127.0.0.1", () => r()));
    rawPort = (raw.address() as AddressInfo).port;
  });
  afterAll(() => {
    raw.close();
  });

  const capturing: Dial = () =>
    new Promise((resolve, reject) => {
      const s = net.connect(rawPort, "127.0.0.1");
      s.once("connect", () => resolve(s));
      s.once("error", reject);
    });

  test("GET sends exactly these bytes", async () => {
    seen.length = 0;
    const r = await httpRequest(capturing, "h", "/path", { timeoutMs: 2000, readBody: true });
    expect(r).toMatchObject({ status: 200, body: "ok" });
    expect(seen).toEqual(["GET /path HTTP/1.1\r\nHost: h\r\nUser-Agent: anyone-tools\r\nAccept: */*\r\nConnection: close\r\n\r\n"]);
  });

  test("POST sends exactly these bytes", async () => {
    seen.length = 0;
    await httpRequest(capturing, "h", "/t", { method: "POST", body: "hi ✓", headers: { Title: "x" }, timeoutMs: 2000, readBody: true });
    expect(seen).toEqual([
      "POST /t HTTP/1.1\r\nHost: h\r\nUser-Agent: anyone-tools\r\nAccept: */*\r\nTitle: x\r\n" +
        "Content-Type: text/plain; charset=utf-8\r\nContent-Length: 6\r\nConnection: close\r\n\r\n" +
        Buffer.from("hi ✓").toString("latin1"),
    ]);
  });

  test("userAgent replaces the default User-Agent value; nothing else changes", async () => {
    seen.length = 0;
    await httpRequest(capturing, "h", "/t", { method: "POST", body: "x", userAgent: "ntfy", timeoutMs: 2000, readBody: true });
    expect(seen[0]).toStartWith("POST /t HTTP/1.1\r\nHost: h\r\nUser-Agent: ntfy\r\nAccept: */*\r\n");
  });

  test("a userAgent with a control character is refused before dialing", async () => {
    let dialed = false;
    const d: Dial = () => ((dialed = true), Promise.reject(new Error("no")));
    await expect(httpRequest(d, "h", "/", { userAgent: "a\r\nX: y", timeoutMs: 1000, readBody: false })).rejects.toThrow(/user agent/);
    await expect(httpRequest(d, "h", "/", { userAgent: "", timeoutMs: 1000, readBody: false })).rejects.toThrow(/user agent/);
    expect(dialed).toBe(false);
  });
});

