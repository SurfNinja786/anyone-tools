import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { decodeChunked, httpGet, tcpReachable, type Dial } from "../src/http";

let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/text") {
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "5" });
      res.end("hello");
    } else if (req.url === "/chunked") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("hel");
      res.write("lo world");
      res.end();
    } else if (req.url === "/big") {
      res.writeHead(200);
      res.end("x".repeat(50_000));
    } else if (req.url === "/hang") {
      // never respond
    } else {
      res.writeHead(404);
      res.end("nope");
    }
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

describe("httpGet", () => {
  test("reads status and body", async () => {
    const r = await httpGet(direct, "x.anyone", "/text", { timeoutMs: 2000, readBody: true });
    expect(r.status).toBe(200);
    expect(r.body).toBe("hello");
    expect(r.ms).toBeGreaterThanOrEqual(0);
  });

  test("decodes chunked bodies", async () => {
    const r = await httpGet(direct, "x.anyone", "/chunked", { timeoutMs: 2000, readBody: true });
    expect(r.body).toBe("hello world");
  });

  test("status-only mode returns without body", async () => {
    const r = await httpGet(direct, "x.anyone", "/missing", { timeoutMs: 2000, readBody: false });
    expect(r.status).toBe(404);
    expect(r.body).toBe("");
  });

  test("times out", async () => {
    await expect(httpGet(direct, "x.anyone", "/hang", { timeoutMs: 300, readBody: false })).rejects.toThrow(/timeout/);
  });

  test("enforces max body size", async () => {
    await expect(
      httpGet(direct, "x.anyone", "/big", { timeoutMs: 2000, readBody: true, maxBodyBytes: 1000 }),
    ).rejects.toThrow(/too large/);
  });

  test("dial failure rejects", async () => {
    const failing: Dial = () => Promise.reject(new Error("socks refused"));
    await expect(httpGet(failing, "x.anyone", "/", { timeoutMs: 500, readBody: false })).rejects.toThrow(/socks refused/);
  });
});

describe("decodeChunked", () => {
  test("decodes with extensions", () => {
    expect(decodeChunked(Buffer.from("3;ext=1\r\nabc\r\n0\r\n\r\n")).toString()).toBe("abc");
  });
  test("throws on garbage", () => {
    expect(() => decodeChunked(Buffer.from("zz\r\nabc"))).toThrow();
  });
  test("throws on a negative chunk size instead of looping", () => {
    expect(() => decodeChunked(Buffer.from("3\r\nabc\r\n-6\r\nxx\r\n0\r\n\r\n"))).toThrow(/chunk size/);
  });
  test("throws on a 0x-prefixed chunk size", () => {
    expect(() => decodeChunked(Buffer.from("0x3\r\nabc\r\n0\r\n\r\n"))).toThrow(/chunk size/);
  });
  test("throws on trailing garbage in a chunk size", () => {
    expect(() => decodeChunked(Buffer.from("3zz\r\nabc\r\n0\r\n\r\n"))).toThrow(/chunk size/);
  });
  test("throws when chunk data is not followed by CRLF", () => {
    expect(() => decodeChunked(Buffer.from("3\r\nabcXY\r\n0\r\n\r\n"))).toThrow(/truncated chunk/);
  });
  test("throws on a body cut off mid-chunk", () => {
    expect(() => decodeChunked(Buffer.from("a\r\nabc"))).toThrow();
  });
  test("throws when the terminating chunk is missing", () => {
    expect(() => decodeChunked(Buffer.from("3\r\nabc\r\n"))).toThrow();
  });
});

describe("tcpReachable", () => {
  test("true for listening port, false for closed", async () => {
    expect(await tcpReachable("127.0.0.1", port, 1000)).toBe(true);
    expect(await tcpReachable("127.0.0.1", 1, 1000)).toBe(false);
  });
});
