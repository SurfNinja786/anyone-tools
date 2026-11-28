import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { Duplex } from "node:stream";
import net, { type AddressInfo } from "node:net";
import { decodeChunked, httpGet, type Dial } from "../src/http";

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

/**
 * A fake socket that runs `onFirstErrorListener` the moment the first "error" listener is attached
 * (the dial guard), so the event lands deterministically before httpGet attaches its own handlers.
 */
function fakeSocket(onFirstErrorListener: (sock: net.Socket) => void): net.Socket {
  const sock = new Duplex({ read() {}, write: (_c, _e, cb) => cb() }) as unknown as net.Socket;
  const on = sock.on.bind(sock);
  let fired = false;
  sock.on = ((event: string, listener: (...args: unknown[]) => void) => {
    on(event, listener);
    if (event === "error" && !fired) {
      fired = true;
      onFirstErrorListener(sock);
    }
    return sock;
  }) as typeof sock.on;
  return sock;
}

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

  test("an error emitted before httpGet attaches its handler rejects fast, not crashes", async () => {
    const early: Dial = async () =>
      fakeSocket((sock) => queueMicrotask(() => sock.emit("error", new Error("early boom"))));
    const t0 = performance.now();
    await expect(httpGet(early, "x.anyone", "/", { timeoutMs: 2000, readBody: false })).rejects.toThrow(/early boom/);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  test("a socket that closes before httpGet attaches its handlers rejects fast", async () => {
    const closing: Dial = async () =>
      fakeSocket((sock) =>
        queueMicrotask(() => {
          sock.push(null);
          sock.emit("end");
          sock.emit("close");
        }),
      );
    const t0 = performance.now();
    await expect(httpGet(closing, "x.anyone", "/", { timeoutMs: 2000, readBody: false })).rejects.toThrow(
      /connection closed before status line/,
    );
    expect(performance.now() - t0).toBeLessThan(500);
  });

  test("an already-destroyed socket rejects fast", async () => {
    const destroyed: Dial = async () => {
      const sock = new Duplex({ read() {}, write: (_c, _e, cb) => cb() }) as unknown as net.Socket;
      sock.destroy();
      return sock;
    };
    const t0 = performance.now();
    await expect(httpGet(destroyed, "x.anyone", "/", { timeoutMs: 2000, readBody: false })).rejects.toThrow(
      /connection closed before status line/,
    );
    expect(performance.now() - t0).toBeLessThan(500);
  });

  test("dial failure rejects", async () => {
    const failing: Dial = () => Promise.reject(new Error("socks refused"));
    await expect(httpGet(failing, "x.anyone", "/", { timeoutMs: 500, readBody: false })).rejects.toThrow(/socks refused/);
  });
});

type RawHandler = (sock: net.Socket) => void;

async function withRawServer<T>(handler: RawHandler, fn: (dial: Dial) => Promise<T>): Promise<T> {
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => {});
    sock.once("data", () => handler(sock));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const rawPort = (srv.address() as AddressInfo).port;
  const dial: Dial = () =>
    new Promise((resolve, reject) => {
      const s = net.connect(rawPort, "127.0.0.1");
      s.once("connect", () => resolve(s));
      s.once("error", reject);
    });
  try {
    return await fn(dial);
  } finally {
    for (const s of sockets) s.destroy();
    srv.close();
  }
}

describe("httpGet against hostile raw servers", () => {
  test("bytes with no CRLF fail with 'too long' well before the timeout", async () => {
    let iv: ReturnType<typeof setInterval> | undefined;
    const t0 = performance.now();
    const err = await withRawServer(
      (sock) => {
        iv = setInterval(() => {
          if (sock.destroyed) return clearInterval(iv);
          sock.write("A".repeat(4096));
        }, 2);
      },
      (dial) => httpGet(dial, "x.anyone", "/", { timeoutMs: 5000, readBody: false }).catch((e) => e),
    );
    clearInterval(iv);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/too long/);
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  test("headers with no end fail with 'headers too long' in body mode", async () => {
    let iv: ReturnType<typeof setInterval> | undefined;
    const err = await withRawServer(
      (sock) => {
        sock.write("HTTP/1.1 200 OK\r\n");
        iv = setInterval(() => {
          if (sock.destroyed) return clearInterval(iv);
          sock.write("X-Junk: " + "a".repeat(4000) + "\r\n");
        }, 2);
      },
      (dial) => httpGet(dial, "x.anyone", "/", { timeoutMs: 5000, readBody: true }).catch((e) => e),
    );
    clearInterval(iv);
    expect(err.message).toMatch(/headers too long/);
  });

  test("an over-cap body fails with the default maxBodyBytes", async () => {
    await withRawServer(
      (sock) => {
        sock.write("HTTP/1.1 200 OK\r\n\r\n");
        sock.end("x".repeat(1_048_576 + 10));
      },
      async (dial) => {
        await expect(httpGet(dial, "x.anyone", "/", { timeoutMs: 5000, readBody: true })).rejects.toThrow(/too large/);
      },
    );
  });

  test("a Content-Length over the cap fails", async () => {
    await withRawServer(
      (sock) => sock.write("HTTP/1.1 200 OK\r\nContent-Length: 99999999\r\n\r\nabc"),
      async (dial) => {
        await expect(httpGet(dial, "x.anyone", "/", { timeoutMs: 5000, readBody: true })).rejects.toThrow(/too large/);
      },
    );
  });

  test("status line split across two writes", async () => {
    const handler: RawHandler = (sock) => {
      sock.write("HTTP/1.");
      setTimeout(() => sock.end("1 200 OK\r\nContent-Length: 2\r\n\r\nok"), 30);
    };
    const statusOnly = await withRawServer(handler, (dial) =>
      httpGet(dial, "x.anyone", "/", { timeoutMs: 2000, readBody: false }),
    );
    expect(statusOnly.status).toBe(200);
    const full = await withRawServer(handler, (dial) => httpGet(dial, "x.anyone", "/", { timeoutMs: 2000, readBody: true }));
    expect(full).toMatchObject({ status: 200, body: "ok" });
  });

  test("connection closing before the header end rejects", async () => {
    await withRawServer(
      (sock) => sock.end("HTTP/1.1 200 OK\r\nContent-Le"),
      async (dial) => {
        await expect(httpGet(dial, "x.anyone", "/", { timeoutMs: 2000, readBody: true })).rejects.toThrow(/incomplete headers/);
      },
    );
  });

  test("timeout fires while reading the body", async () => {
    await withRawServer(
      (sock) => sock.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhello"),
      async (dial) => {
        await expect(httpGet(dial, "x.anyone", "/", { timeoutMs: 300, readBody: true })).rejects.toThrow(/timeout after 300ms/);
      },
    );
  });

  test("Content-Length response completes without waiting for close", async () => {
    const r = await withRawServer(
      (sock) => sock.write("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello"),
      (dial) => httpGet(dial, "x.anyone", "/", { timeoutMs: 3000, readBody: true }),
    );
    expect(r).toMatchObject({ status: 200, body: "hello" });
    expect(r.ms).toBeLessThan(1000);
  });

  test("Content-Length response closed early rejects with truncated body", async () => {
    await withRawServer(
      (sock) => sock.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhello"),
      async (dial) => {
        await expect(httpGet(dial, "x.anyone", "/", { timeoutMs: 2000, readBody: true })).rejects.toThrow(/truncated body/);
      },
    );
  });
});

describe("httpGet dial deadline", () => {
  test("a dial that never resolves times out within about timeoutMs", async () => {
    const never: Dial = () => new Promise(() => {});
    const t0 = performance.now();
    const err = await httpGet(never, "x.anyone", "/", { timeoutMs: 200, readBody: false }).catch((e) => e);
    expect(err.message).toMatch(/timeout after 200ms.*\(connect\)/);
    expect(performance.now() - t0).toBeLessThan(600);
  });

  test("a socket that arrives after the timeout is destroyed", async () => {
    let late: net.Socket | undefined;
    const slow: Dial = () =>
      new Promise((resolve) => {
        setTimeout(() => {
          const s = net.connect(port, "127.0.0.1");
          s.once("connect", () => {
            late = s;
            resolve(s);
          });
        }, 250);
      });
    await expect(httpGet(slow, "x.anyone", "/text", { timeoutMs: 100, readBody: false })).rejects.toThrow(/timeout/);
    await new Promise((r) => setTimeout(r, 400));
    expect(late).toBeDefined();
    expect(late!.destroyed).toBe(true);
  });
});

describe("httpGet request validation", () => {
  const counting = () => {
    let calls = 0;
    const dial: Dial = () => {
      calls++;
      return Promise.reject(new Error("should not dial"));
    };
    return { dial, calls: () => calls };
  };

  test("rejects hosts that could inject headers", async () => {
    for (const host of ["x.anyone\r\nEvil: 1", "x.anyone ", "", "X.ANYONE", "a".repeat(254)]) {
      const c = counting();
      await expect(httpGet(c.dial, host, "/", { timeoutMs: 500, readBody: false })).rejects.toThrow(/invalid host/);
      expect(c.calls()).toBe(0);
    }
  });

  test("rejects paths that are not absolute or contain control chars or spaces", async () => {
    for (const path of ["tld/anyone", "", "/a b", "/a\r\nEvil: 1", "/a\x00", "/a\x7f", "/a\t"]) {
      const c = counting();
      await expect(httpGet(c.dial, "x.anyone", path, { timeoutMs: 500, readBody: false })).rejects.toThrow(/invalid path/);
      expect(c.calls()).toBe(0);
    }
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
