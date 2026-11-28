import { describe, expect, test } from "bun:test";
import { NetError, readCapped, realNet, requireHttps } from "../src/net";

const noDial = () => Promise.reject(new Error("no dial in tests"));

describe("requireHttps", () => {
  test("accepts https and refuses everything else", () => {
    expect(requireHttps("https://ntfy.sh/x").hostname).toBe("ntfy.sh");
    expect(() => requireHttps("http://ntfy.sh/x")).toThrow(NetError);
    expect(() => requireHttps("file:///etc/passwd")).toThrow(NetError);
    expect(() => requireHttps("not a url")).toThrow(NetError);
  });
});

describe("readCapped", () => {
  test("reads a body under the cap", async () => {
    expect(new TextDecoder().decode(await readCapped(new Response("hello"), 10))).toBe("hello");
  });
  test("refuses a declared Content-Length over the cap without reading", async () => {
    const res = new Response("x", { headers: { "Content-Length": "999" } });
    await expect(readCapped(res, 10)).rejects.toThrow(/too large/);
  });
  test("refuses a streamed body that grows past the cap", async () => {
    const stream = new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array(6));
      },
    });
    await expect(readCapped(new Response(stream), 10)).rejects.toThrow(/too large/);
  });
});

describe("realNet", () => {
  test("httpsGet passes a timeout signal and returns status and capped bytes", async () => {
    let seen: RequestInit | undefined;
    const net = realNet({
      dial: noDial,
      fetchImpl: async (_url, init) => {
        seen = init;
        return new Response("key", { status: 200 });
      },
    });
    const r = await net.httpsGet("https://deb.en.anyone.tech/anon.asc", { maxBytes: 100, timeoutMs: 1000 });
    expect(r.status).toBe(200);
    expect(new TextDecoder().decode(r.body)).toBe("key");
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
    expect(seen?.redirect).toBe("follow");
  });

  test("httpsGet refuses plain http before fetching", async () => {
    let called = false;
    const net = realNet({ dial: noDial, fetchImpl: async () => ((called = true), new Response("")) });
    await expect(net.httpsGet("http://x/y", { maxBytes: 1, timeoutMs: 1 })).rejects.toThrow(NetError);
    expect(called).toBe(false);
  });

  test("httpsGet refuses a redirect that ended on plain http", async () => {
    const res = new Response("x");
    Object.defineProperty(res, "url", { value: "http://evil.example/x" });
    const net = realNet({ dial: noDial, fetchImpl: async () => res });
    await expect(net.httpsGet("https://x/y", { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(/HTTPS/);
  });

  test("httpsPost sends method, body and headers, refuses redirects, returns the status", async () => {
    let seen: RequestInit | undefined;
    const net = realNet({
      dial: noDial,
      fetchImpl: async (_url, init) => {
        seen = init;
        return new Response("ok", { status: 201 });
      },
    });
    const status = await net.httpsPost("https://ntfy.sh/topic", "msg", { headers: { Title: "t" }, timeoutMs: 1000 });
    expect(status).toBe(201);
    expect(seen?.method).toBe("POST");
    expect(seen?.body).toBe("msg");
    expect(seen?.redirect).toBe("error");
    expect((seen?.headers as Record<string, string>).Title).toBe("t");
  });
});
