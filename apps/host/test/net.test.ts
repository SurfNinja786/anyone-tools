import { describe, expect, test } from "bun:test";
import { MAX_POST_BODY_BYTES, MAX_REDIRECTS, NetError, readCapped, realNet, requireHttps } from "../src/net";

const noDial = () => Promise.reject(new Error("no dial in tests"));

describe("requireHttps", () => {
  test("accepts https and refuses everything else", () => {
    expect(requireHttps("https://ntfy.sh/x").hostname).toBe("ntfy.sh");
    expect(() => requireHttps("http://ntfy.sh/x")).toThrow(NetError);
    expect(() => requireHttps("file:///etc/passwd")).toThrow(NetError);
    expect(() => requireHttps("not a url")).toThrow(NetError);
    expect(requireHttps(new URL("/p", "https://ntfy.sh/a")).href).toBe("https://ntfy.sh/p");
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
    expect(seen?.redirect).toBe("manual");
  });

  test("httpsGet refuses plain http before fetching", async () => {
    let called = false;
    const net = realNet({ dial: noDial, fetchImpl: async () => ((called = true), new Response("")) });
    await expect(net.httpsGet("http://x/y", { maxBytes: 1, timeoutMs: 1 })).rejects.toThrow(NetError);
    expect(called).toBe(false);
  });

  /** A fetch that answers each URL from a script; a string value is a 302 to that Location. */
  function scripted(routes: Record<string, string | (() => Response)>) {
    const fetched: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      fetched.push(url);
      expect(init.redirect).toBe("manual");
      const r = routes[url];
      if (r === undefined) return new Response("missing", { status: 404 });
      if (typeof r === "string") return new Response(null, { status: 302, headers: { Location: r } });
      return r();
    };
    return { fetched, net: realNet({ dial: noDial, fetchImpl }) };
  }

  test("httpsGet follows a redirect to https, resolving a relative Location", async () => {
    const { fetched, net } = scripted({
      "https://a.example/start": "https://b.example/next",
      "https://b.example/next": "/final?x=1",
      "https://b.example/final?x=1": () => new Response("done", { status: 200 }),
    });
    const r = await net.httpsGet("https://a.example/start", { maxBytes: 100, timeoutMs: 1000 });
    expect(new TextDecoder().decode(r.body)).toBe("done");
    expect(fetched).toEqual(["https://a.example/start", "https://b.example/next", "https://b.example/final?x=1"]);
  });

  test("httpsGet refuses a redirect to plain http without fetching it", async () => {
    const { fetched, net } = scripted({ "https://a.example/": "http://evil.example/x" });
    await expect(net.httpsGet("https://a.example/", { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(NetError);
    expect(fetched).toEqual(["https://a.example/"]);
  });

  test("httpsGet refuses a redirect to another scheme, even relative to an https page", async () => {
    const { net } = scripted({ "https://a.example/": "file:///etc/passwd" });
    await expect(net.httpsGet("https://a.example/", { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(/only HTTPS/);
  });

  test("httpsGet follows 5 redirects and refuses a 6th", async () => {
    const chain = (n: number) => {
      const routes: Record<string, string | (() => Response)> = {};
      for (let i = 0; i < n; i++) routes[`https://h.example/${i}`] = `https://h.example/${i + 1}`;
      routes[`https://h.example/${n}`] = () => new Response("end");
      return scripted(routes).net;
    };
    expect(MAX_REDIRECTS).toBe(5);
    const ok = await chain(5).httpsGet("https://h.example/0", { maxBytes: 10, timeoutMs: 1000 });
    expect(new TextDecoder().decode(ok.body)).toBe("end");
    await expect(chain(6).httpsGet("https://h.example/0", { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(/too many redirects/);
  });

  test("a 3xx without a Location is returned as it is", async () => {
    const { net } = scripted({ "https://a.example/": () => new Response("nm", { status: 304 }) });
    expect((await net.httpsGet("https://a.example/", { maxBytes: 10, timeoutMs: 1000 })).status).toBe(304);
  });

  /** A fetch that never answers, and rejects with the signal's reason when it aborts, like fetch. */
  const hanging = async (_url: string, init: RequestInit) =>
    new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));

  test("a timeout becomes a NetError for GET and POST", async () => {
    const net = realNet({ dial: noDial, fetchImpl: hanging });
    const get = await net.httpsGet("https://a.example/", { maxBytes: 10, timeoutMs: 30 }).catch((e) => e);
    expect(get).toBeInstanceOf(NetError);
    expect(get.message).toContain("timed out after 30 ms");
    const post = await net.httpsPost("https://a.example/", "x", { headers: {}, timeoutMs: 30 }).catch((e) => e);
    expect(post).toBeInstanceOf(NetError);
    expect(post.message).toContain("timed out after 30 ms");
  });

  test("a timeout while reading the body becomes a NetError", async () => {
    const net = realNet({
      dial: noDial,
      fetchImpl: async (_url, init) =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(1));
              init.signal!.addEventListener("abort", () => c.error(init.signal!.reason));
            },
          }),
        ),
    });
    await expect(net.httpsGet("https://a.example/", { maxBytes: 10, timeoutMs: 30 })).rejects.toThrow(NetError);
  });

  test("a connection failure becomes a NetError", async () => {
    const net = realNet({ dial: noDial, fetchImpl: async () => Promise.reject(new TypeError("Unable to connect")) });
    await expect(net.httpsGet("https://a.example/", { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(NetError);
    await expect(net.httpsPost("https://a.example/", "x", { headers: {}, timeoutMs: 1000 })).rejects.toThrow(NetError);
  });

  test("httpsPost refuses a body over 8 KiB (in bytes) before fetching", async () => {
    let called = false;
    const net = realNet({ dial: noDial, fetchImpl: async () => ((called = true), new Response("")) });
    expect(MAX_POST_BODY_BYTES).toBe(8192);
    await expect(net.httpsPost("https://a.example/", "x".repeat(8193), { headers: {}, timeoutMs: 1000 })).rejects.toThrow(/too large/);
    await expect(net.httpsPost("https://a.example/", "é".repeat(4097), { headers: {}, timeoutMs: 1000 })).rejects.toThrow(/too large/);
    expect(called).toBe(false);
    await net.httpsPost("https://a.example/", "x".repeat(8192), { headers: {}, timeoutMs: 1000 });
    expect(called).toBe(true);
  });

  test("httpsPost sends the caller's headers, User-Agent included, as given", async () => {
    let sent: Headers | null = null;
    const net = realNet({ dial: noDial, fetchImpl: async (_u, init) => ((sent = new Headers(init.headers)), new Response("")) });
    await net.httpsPost("https://a.example/", "x", { headers: { Title: "Server alert", "User-Agent": "ntfy" }, timeoutMs: 1000 });
    expect(sent!.get("user-agent")).toBe("ntfy");
    expect(sent!.get("title")).toBe("Server alert");
  });

  test("httpsPost refuses plain http before fetching", async () => {
    let called = false;
    const net = realNet({ dial: noDial, fetchImpl: async () => ((called = true), new Response("")) });
    await expect(net.httpsPost("http://a.example/", "x", { headers: {}, timeoutMs: 1000 })).rejects.toThrow(NetError);
    expect(called).toBe(false);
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

describe("realNet httpsDownload", () => {
  const chunked = (sizes: number[], headers: Record<string, string> = {}) => {
    const parts = sizes.map((n, i) => new Uint8Array(n).fill(i + 1));
    return new Response(
      new ReadableStream({
        pull(c) {
          const next = parts.shift();
          if (next) c.enqueue(next);
          else c.close();
        },
      }),
      { status: 200, headers },
    );
  };

  test("streams every chunk to the sink and returns the byte count", async () => {
    const net = realNet({ dial: noDial, fetchImpl: async () => chunked([3, 5]) });
    const got: number[] = [];
    const r = await net.httpsDownload("https://a.example/bin", async (c) => void got.push(...c), { maxBytes: 100, timeoutMs: 1000 });
    expect(r).toEqual({ status: 200, bytes: 8 });
    expect(got).toEqual([1, 1, 1, 2, 2, 2, 2, 2]);
  });

  test("a body that grows past maxBytes is aborted with a NetError; the sink never sees more than the cap", async () => {
    const net = realNet({ dial: noDial, fetchImpl: async () => chunked([6, 6, 6]) });
    let seen = 0;
    const err = await net.httpsDownload("https://a.example/bin", async (c) => void (seen += c.length), { maxBytes: 10, timeoutMs: 1000 }).catch((e) => e);
    expect(err).toBeInstanceOf(NetError);
    expect(err.message).toMatch(/too large/);
    expect(seen).toBeLessThanOrEqual(10);
  });

  test("a declared Content-Length over the cap is refused before the sink is called", async () => {
    const net = realNet({ dial: noDial, fetchImpl: async () => chunked([1], { "Content-Length": "999" }) });
    let called = false;
    await expect(net.httpsDownload("https://a.example/bin", async () => void (called = true), { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(/too large/);
    expect(called).toBe(false);
  });

  test("follows redirects hop by hop and refuses one to plain http", async () => {
    let n = 0;
    const net = realNet({
      dial: noDial,
      fetchImpl: async (url) => {
        n++;
        if (url === "https://a.example/bin") return new Response(null, { status: 302, headers: { Location: "https://cdn.example/x" } });
        if (url === "https://cdn.example/x") return new Response(null, { status: 302, headers: { Location: "http://cdn.example/y" } });
        return chunked([1]);
      },
    });
    await expect(net.httpsDownload("https://a.example/bin", async () => {}, { maxBytes: 10, timeoutMs: 1000 })).rejects.toThrow(/only HTTPS/);
    expect(n).toBe(2);
  });

  test("a non-200 answer is returned without calling the sink", async () => {
    const net = realNet({ dial: noDial, fetchImpl: async () => new Response("nope", { status: 404 }) });
    let called = false;
    expect(await net.httpsDownload("https://a.example/bin", async () => void (called = true), { maxBytes: 10, timeoutMs: 1000 })).toEqual({ status: 404, bytes: 0 });
    expect(called).toBe(false);
  });

  test("a sink error is passed through as is, not turned into a NetError", async () => {
    const net = realNet({ dial: noDial, fetchImpl: async () => chunked([3]) });
    const boom = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    await expect(net.httpsDownload("https://a.example/bin", async () => Promise.reject(boom), { maxBytes: 10, timeoutMs: 1000 })).rejects.toBe(boom);
  });
});
