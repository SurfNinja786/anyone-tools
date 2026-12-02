import { sanitizeLogLine } from "@anyone-tools/common";
import { isValidAddress } from "@anyone-tools/hosts-list";
import { createConnection } from "node:net";
import { PATHS } from "../paths";
import type { Sys } from "../sys";

/**
 * anon's control port, used for one thing: HSFETCH, which makes anon's client fetch a hidden
 * service's descriptor again.
 *
 * Why (E2E run 2, anon 0.4.10.2): after setup re-used kept keys, anon restarted and its client
 * fetched the site's descriptor at once, while the directories still held the previous run's copy,
 * whose intro points were dead. The client kept that stale copy and never fetched it again: every
 * probe through 127.0.0.1:9050 timed out for 28+ minutes. HSFETCH on the control socket made the
 * site reachable within about 10 s. The probe goes through the same anon that hosts the site, so
 * its stale cache is what made anyone-host report the site as down.
 *
 * The socket and cookie are the Debian package's defaults (ControlSocket /run/anon/control,
 * CookieAuthentication 1); root can read the cookie. Missing either one means "not available":
 * callers then simply go on without a refresh.
 */

/** The whole exchange (cookie read, connect, AUTHENTICATE, HSFETCH). */
export const REFRESH_TIMEOUT_MS = 5_000;
/**
 * HSFETCH only starts the fetch; anon answers 250 at once and fetches in the background (about
 * 10 s on the real server). Callers wait this long after an accepted refresh before probing again,
 * so the next probe uses the new descriptor rather than racing it.
 */
export const REFRESH_SETTLE_MS = 10_000;
/** Everything anon may send back over one connection. Our replies are a few bytes each. */
export const CONTROL_MAX_REPLY_BYTES = 4096;
/** The control cookie is 32 bytes; anything up to this is read, then checked. */
const COOKIE_MAX_BYTES = 64;
const COOKIE_BYTES = 32;
const DETAIL_MAX_CHARS = 200;
const SUFFIX = ".anyone";

/** One open control connection. */
export interface ControlConn {
  write(text: string): void;
  /** The next chunk received, or null once the connection is closed. */
  read(): Promise<Uint8Array | null>;
  /** Idempotent. A pending read() resolves with null. */
  close(): void;
}

export interface AnonControlDeps {
  sys: Pick<Sys, "readFileNoFollow">;
  /** Opens a unix socket. Aborting `signal` must close it (or reject a connect still in progress). */
  connect: (path: string, signal: AbortSignal) => Promise<ControlConn>;
  /** Default REFRESH_TIMEOUT_MS. */
  timeoutMs?: number;
}

export interface RefreshResult {
  ok: boolean;
  detail: string;
}

/** A failure that ends the exchange with this detail. */
class ControlError extends Error {}

const clean = (text: string) => {
  const s = sanitizeLogLine(text);
  return s.length > DETAIL_MAX_CHARS ? `${s.slice(0, DETAIL_MAX_CHARS)}...` : s;
};
const codeOf = (e: unknown) => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : null;
};
const describe = (e: unknown) => clean(codeOf(e) ?? (e instanceof Error ? e.message : String(e)));

/** Reads CRLF lines from a connection, at most CONTROL_MAX_REPLY_BYTES in all. */
class LineReader {
  private buf = "";
  private total = 0;
  constructor(private readonly conn: ControlConn) {}

  async line(): Promise<string> {
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        if (nl === 0 || this.buf[nl - 1] !== "\r") throw new ControlError("anon's control reply did not end in CRLF");
        const line = this.buf.slice(0, nl - 1);
        this.buf = this.buf.slice(nl + 1);
        return line;
      }
      const chunk = await this.conn.read();
      if (chunk === null) throw new ControlError("anon closed its control connection");
      this.total += chunk.length;
      if (this.total > CONTROL_MAX_REPLY_BYTES) throw new ControlError(`anon's control reply was over ${CONTROL_MAX_REPLY_BYTES} bytes`);
      // latin1 keeps one char per byte, so the byte cap and the line split stay exact.
      this.buf += Buffer.from(chunk).toString("latin1");
    }
  }

  /**
   * One reply: "NNN-text" lines, "NNN+text" followed by data lines up to ".", then the final
   * "NNN text". Returns the final line's code and text.
   */
  async reply(): Promise<{ code: string; text: string }> {
    for (;;) {
      const line = await this.line();
      const m = /^(\d{3})([ +-])(.*)$/.exec(line);
      if (!m) throw new ControlError(`unexpected reply from anon: ${clean(line)}`);
      if (m[2] === " ") return { code: m[1]!, text: line };
      if (m[2] === "+") while ((await this.line()) !== ".");
    }
  }
}

async function exchange(conn: ControlConn, cookieHex: string, label: string): Promise<RefreshResult> {
  const lines = new LineReader(conn);
  conn.write(`AUTHENTICATE ${cookieHex}\r\n`);
  const auth = await lines.reply();
  if (auth.code !== "250") return { ok: false, detail: `anon refused the control cookie: ${clean(auth.text)}` };
  conn.write(`HSFETCH ${label}\r\n`);
  const fetch = await lines.reply();
  if (fetch.code !== "250") return { ok: false, detail: `anon refused HSFETCH: ${clean(fetch.text)}` };
  conn.write("QUIT\r\n");
  return { ok: true, detail: "asked anon to fetch the site's descriptor again" };
}

async function attempt(address: string, deps: AnonControlDeps, signal: AbortSignal, onConn: (c: ControlConn) => void): Promise<RefreshResult> {
  let cookie: Uint8Array;
  try {
    cookie = await deps.sys.readFileNoFollow(PATHS.anonControlCookie, { maxBytes: COOKIE_MAX_BYTES });
  } catch (e) {
    const code = codeOf(e);
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, detail: `not available: ${PATHS.anonControlCookie} does not exist` };
    return { ok: false, detail: `could not read ${PATHS.anonControlCookie} (${describe(e)})` };
  }
  if (cookie.length !== COOKIE_BYTES) {
    return { ok: false, detail: `${PATHS.anonControlCookie} is ${cookie.length} bytes, not the ${COOKIE_BYTES} bytes of a control cookie` };
  }
  let conn: ControlConn;
  try {
    conn = await deps.connect(PATHS.anonControlSocket, signal);
  } catch (e) {
    const code = codeOf(e);
    if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTDIR") {
      return { ok: false, detail: `not available: ${PATHS.anonControlSocket} (${code})` };
    }
    return { ok: false, detail: `could not connect to ${PATHS.anonControlSocket} (${describe(e)})` };
  }
  onConn(conn);
  if (signal.aborted) return { ok: false, detail: "aborted" }; // the deadline passed while connecting
  return exchange(conn, Buffer.from(cookie).toString("hex"), address.slice(0, -SUFFIX.length));
}

/**
 * Asks anon (over its control socket) to fetch `address`'s descriptor again: AUTHENTICATE with
 * the cookie, then HSFETCH <label>. ok when both answered 250; anon then fetches in the
 * background (a few seconds). Never throws: every failure, a missing socket or cookie ("not
 * available: ..."), a refusal, a timeout or a malformed reply, is a result with a clean detail.
 */
export async function refreshDescriptor(address: string, deps: AnonControlDeps): Promise<RefreshResult> {
  if (typeof address !== "string" || !address.endsWith(SUFFIX) || !isValidAddress(address)) {
    return { ok: false, detail: `not a valid .anyone address: ${clean(String(address))}` };
  }
  const timeoutMs = deps.timeoutMs ?? REFRESH_TIMEOUT_MS;
  const abort = new AbortController();
  let conn: ControlConn | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<RefreshResult>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve({ ok: false, detail: `anon's control socket did not answer within ${timeoutMs} ms` });
    }, timeoutMs);
  });
  const work = attempt(address, deps, abort.signal, (c) => (conn = c)).catch(
    (e): RefreshResult => (e instanceof ControlError ? { ok: false, detail: e.message } : { ok: false, detail: `control connection failed (${describe(e)})` }),
  );
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    try {
      (conn as ControlConn | null)?.close();
    } catch {
      // closing is best effort
    }
  }
}

/** The real unix-socket connection (node:net). */
export function connectUnix(path: string, signal: AbortSignal): Promise<ControlConn> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path });
    const queue: (Uint8Array | null)[] = [];
    let waiter: ((c: Uint8Array | null) => void) | null = null;
    let ended = false;
    const deliver = (c: Uint8Array | null) => {
      if (ended) return;
      if (c === null) ended = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(c);
      } else queue.push(c);
    };
    const conn: ControlConn = {
      write: (text) => void socket.write(text),
      read: () => (queue.length > 0 ? Promise.resolve(queue.shift()!) : ended ? Promise.resolve(null) : new Promise((r) => (waiter = r))),
      close: () => {
        socket.destroy();
        deliver(null);
      },
    };
    const onAbort = () => {
      socket.destroy();
      deliver(null);
      reject(new Error("aborted"));
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => resolve(conn));
    socket.on("data", (c: Buffer) => deliver(new Uint8Array(c)));
    socket.on("error", (e) => {
      deliver(null);
      reject(e); // no effect once connected
    });
    socket.on("close", () => deliver(null));
  });
}

/** The real deps: the cookie through sys, the socket through node:net. */
export function anonControl(sys: Sys): AnonControlDeps {
  return { sys, connect: connectUnix };
}
