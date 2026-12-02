import { describe, expect, test } from "bun:test";
import { LIVE_SIGNERS } from "@anyone-tools/hosts-list";
import { PATHS } from "../src/paths";
import {
  CONTROL_MAX_REPLY_BYTES,
  REFRESH_TIMEOUT_MS,
  refreshDescriptor,
  type AnonControlDeps,
  type ControlConn,
} from "../src/system/anon-control";
import { FakeSys } from "./helpers/fake-sys";

const ADDRESS = LIVE_SIGNERS[0]!;
const LABEL = ADDRESS.slice(0, -".anyone".length);
const COOKIE = Uint8Array.from({ length: 32 }, (_, i) => i);
const COOKIE_HEX = Buffer.from(COOKIE).toString("hex");

/**
 * A scripted control connection: `reply(command)` answers each CRLF-terminated command written,
 * as raw text (null: say nothing). Records what was written and whether it was closed.
 */
function fakeConn(reply: (command: string) => string | null) {
  const written: string[] = [];
  const queue: (Uint8Array | null)[] = [];
  let waiter: ((c: Uint8Array | null) => void) | null = null;
  let closed = false;
  const push = (c: Uint8Array | null) => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(c);
    } else queue.push(c);
  };
  const conn: ControlConn = {
    write: (text) => {
      for (const line of text.split("\r\n").filter(Boolean)) {
        written.push(line);
        const r = reply(line);
        if (r !== null) push(new TextEncoder().encode(r));
      }
    },
    read: () => (queue.length ? Promise.resolve(queue.shift()!) : new Promise((r) => (waiter = r))),
    close: () => {
      closed = true;
      push(null);
    },
  };
  return { conn, written, closed: () => closed };
}

function deps(over: Partial<AnonControlDeps> & { conn?: ControlConn; sys?: FakeSys } = {}): AnonControlDeps & { paths: string[] } {
  const paths: string[] = [];
  const sys = over.sys ?? new FakeSys().seedFile(PATHS.anonControlCookie, COOKIE, 0o640);
  return {
    sys,
    connect: async (path) => {
      paths.push(path);
      if (!over.conn) throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
      return over.conn;
    },
    timeoutMs: over.timeoutMs,
    paths,
    ...(over.connect ? { connect: over.connect } : {}),
  };
}

const happy = (command: string) => (command.startsWith("AUTHENTICATE ") || command.startsWith("HSFETCH ") ? "250 OK\r\n" : null);

describe("refreshDescriptor: anon's control protocol", () => {
  test("success: authenticates with the cookie, sends HSFETCH <label>, sees 250", async () => {
    const c = fakeConn(happy);
    const d = deps({ conn: c.conn });
    const r = await refreshDescriptor(ADDRESS, d);
    expect(r).toEqual({ ok: true, detail: "asked anon to fetch the site's descriptor again" });
    expect(d.paths).toEqual([PATHS.anonControlSocket]);
    expect(c.written.slice(0, 2)).toEqual([`AUTHENTICATE ${COOKIE_HEX}`, `HSFETCH ${LABEL}`]);
    expect(c.closed()).toBe(true);
    expect(PATHS.anonControlSocket).toBe("/run/anon/control");
    expect(PATHS.anonControlCookie).toBe("/run/anon/control.authcookie");
    expect(REFRESH_TIMEOUT_MS).toBe(5_000);
  });

  test("the cookie is read without following links, at most 64 bytes", async () => {
    const sys = new FakeSys().seedFile(PATHS.anonControlCookie, COOKIE, 0o640);
    const seen: { path: string; maxBytes: number }[] = [];
    const read = sys.readFileNoFollow.bind(sys);
    sys.readFileNoFollow = (path, opts) => (seen.push({ path, maxBytes: opts.maxBytes }), read(path, opts));
    await refreshDescriptor(ADDRESS, deps({ sys, conn: fakeConn(happy).conn }));
    expect(seen).toEqual([{ path: PATHS.anonControlCookie, maxBytes: 64 }]);
  });

  test("authentication refused: not ok, HSFETCH never sent, the reply is in the detail", async () => {
    const c = fakeConn((cmd) => (cmd.startsWith("AUTHENTICATE") ? "515 Authentication failed: Wrong length on authentication cookie.\r\n" : "250 OK\r\n"));
    const r = await refreshDescriptor(ADDRESS, deps({ conn: c.conn }));
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("515 Authentication failed");
    expect(c.written.some((l) => l.startsWith("HSFETCH"))).toBe(false);
    expect(c.closed()).toBe(true);
  });

  test("HSFETCH refused: not ok", async () => {
    const c = fakeConn((cmd) => (cmd.startsWith("AUTHENTICATE") ? "250 OK\r\n" : cmd.startsWith("HSFETCH") ? "552 Unrecognized \"onion address\"\r\n" : null));
    const r = await refreshDescriptor(ADDRESS, deps({ conn: c.conn }));
    expect(r).toMatchObject({ ok: false });
    expect(r.detail).toContain("552");
  });

  test("a missing socket is 'not available', never a throw", async () => {
    const r = await refreshDescriptor(ADDRESS, deps());
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/^not available: /);
    expect(r.detail).toContain(PATHS.anonControlSocket);
  });

  test("a refused socket (anon not running) is 'not available' too", async () => {
    const d = deps({ connect: async () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })) });
    expect((await refreshDescriptor(ADDRESS, d)).detail).toMatch(/^not available: /);
  });

  test("a missing cookie is 'not available', and the socket is not even opened", async () => {
    const c = fakeConn(happy);
    const d = deps({ sys: new FakeSys(), conn: c.conn });
    const r = await refreshDescriptor(ADDRESS, d);
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/^not available: /);
    expect(r.detail).toContain(PATHS.anonControlCookie);
    expect(d.paths).toEqual([]);
  });

  test("a cookie of the wrong length is refused before connecting", async () => {
    const d = deps({ sys: new FakeSys().seedFile(PATHS.anonControlCookie, new Uint8Array(10), 0o640), conn: fakeConn(happy).conn });
    const r = await refreshDescriptor(ADDRESS, d);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("32 bytes");
    expect(d.paths).toEqual([]);
  });

  test("a silent anon times out within the deadline, and the connection is closed", async () => {
    const c = fakeConn(() => null);
    const start = performance.now();
    const r = await refreshDescriptor(ADDRESS, deps({ conn: c.conn, timeoutMs: 30 }));
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(r).toEqual({ ok: false, detail: "anon's control socket did not answer within 30 ms" });
    expect(c.closed()).toBe(true);
  });

  test("a connect that hangs times out too", async () => {
    let aborted = false;
    const d = deps({
      connect: (_path, signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => ((aborted = true), reject(new Error("aborted"))))),
      timeoutMs: 30,
    });
    const r = await refreshDescriptor(ADDRESS, d);
    expect(r.detail).toContain("did not answer within 30 ms");
    expect(aborted).toBe(true);
  });

  test("an oversize reply (over 4 KiB) is cut off: not ok", async () => {
    const c = fakeConn((cmd) => (cmd.startsWith("AUTHENTICATE") ? `250-${"x".repeat(CONTROL_MAX_REPLY_BYTES)}\r\n250 OK\r\n` : "250 OK\r\n"));
    const r = await refreshDescriptor(ADDRESS, deps({ conn: c.conn }));
    expect(CONTROL_MAX_REPLY_BYTES).toBe(4096);
    expect(r).toEqual({ ok: false, detail: "anon's control reply was over 4096 bytes" });
    expect(c.written.some((l) => l.startsWith("HSFETCH"))).toBe(false);
  });

  test("a reply whose line does not end in CRLF is refused", async () => {
    const c = fakeConn((cmd) => (cmd.startsWith("AUTHENTICATE") ? "250 OK\n" : "250 OK\r\n"));
    const r = await refreshDescriptor(ADDRESS, deps({ conn: c.conn }));
    expect(r).toMatchObject({ ok: false });
    expect(r.detail).toContain("not end in CRLF");
  });

  test("a garbled reply line is refused", async () => {
    const c = fakeConn(() => "hello there\r\n");
    const r = await refreshDescriptor(ADDRESS, deps({ conn: c.conn }));
    expect(r).toMatchObject({ ok: false });
    expect(r.detail).toContain("unexpected reply");
  });

  test("a multi-line 250 reply is read to its end", async () => {
    const c = fakeConn((cmd) => (cmd.startsWith("AUTHENTICATE") ? "250-first\r\n250+data\r\nsome data\r\n.\r\n250 OK\r\n" : "250 OK\r\n"));
    expect((await refreshDescriptor(ADDRESS, deps({ conn: c.conn }))).ok).toBe(true);
  });

  test("a reply split over many chunks is put back together", async () => {
    const queue: (Uint8Array | null)[] = [];
    const enc = (s: string) => new TextEncoder().encode(s);
    const conn: ControlConn = {
      write: (text) => {
        if (text.startsWith("AUTHENTICATE") || text.startsWith("HSFETCH")) for (const ch of "250 OK\r\n") queue.push(enc(ch));
      },
      read: async () => queue.shift() ?? null,
      close: () => {},
    };
    expect((await refreshDescriptor(ADDRESS, deps({ conn }))).ok).toBe(true);
  });

  test("the connection closing early is not ok", async () => {
    const c = fakeConn(() => null);
    const d = deps({ conn: { ...c.conn, write: (t) => (c.conn.write(t), c.conn.close()) } });
    const r = await refreshDescriptor(ADDRESS, d);
    expect(r).toEqual({ ok: false, detail: "anon closed its control connection" });
  });

  test("control characters in a reply are escaped in the detail, and it is kept short", async () => {
    const c = fakeConn(() => `515 bad\x1b[31m${"y".repeat(1000)}\r\n`);
    const r = await refreshDescriptor(ADDRESS, deps({ conn: c.conn }));
    expect(r.detail).not.toContain("\x1b");
    expect(r.detail).toContain("\\x1b");
    expect(r.detail.length).toBeLessThan(400);
  });

  test("an invalid address is refused before anything is read or opened", async () => {
    for (const bad of ["", "example.com", `${LABEL}.onion`, `${LABEL}`, `${LABEL}.anyone\r\nSIGNAL HALT`, "a".repeat(56) + ".anyone"]) {
      const d = deps({ conn: fakeConn(happy).conn });
      const r = await refreshDescriptor(bad, d);
      expect(r.ok).toBe(false);
      expect(r.detail).toContain("not a valid .anyone address");
      expect(d.paths).toEqual([]);
    }
  });

  test("a connect or read that throws something odd is still a result, never a throw", async () => {
    const r1 = await refreshDescriptor(ADDRESS, deps({ connect: async () => Promise.reject("boom") }));
    expect(r1.ok).toBe(false);
    const conn: ControlConn = { write: () => {}, read: () => Promise.reject(new Error("EPIPE")), close: () => {} };
    const r2 = await refreshDescriptor(ADDRESS, deps({ conn }));
    expect(r2).toMatchObject({ ok: false });
    expect(r2.detail).toContain("EPIPE");
  });
});
