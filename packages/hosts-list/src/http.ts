import type { Socket } from "node:net";
import { SocksClient } from "socks";

export type Dial = (host: string, port: number, timeoutMs: number) => Promise<Socket>;

export interface HttpGetOptions {
  timeoutMs: number;
  /** false: resolve as soon as the status line arrives and never read the body. */
  readBody: boolean;
  /** Cap on the decoded body. Default 1 MiB. */
  maxBodyBytes?: number;
  /** Cap on the status line and header block. Default 16 KiB. */
  maxHeaderBytes?: number;
}

export interface HttpResult {
  status: number;
  body: string;
  ms: number;
}

export interface HttpRequestOptions extends HttpGetOptions {
  /** Default GET. */
  method?: "GET" | "POST";
  /** UTF-8 request body, POST only, at most MAX_REQUEST_BODY_BYTES bytes. */
  body?: string;
  /**
   * Extra request headers (at most 16, each name once, ignoring case). Names are letters, digits and hyphens; values are printable
   * ASCII up to 512 chars. Host, Content-Length, Transfer-Encoding, Connection, User-Agent and
   * Accept are set by httpRequest and cannot be overridden.
   */
  headers?: Record<string, string>;
  /** User-Agent value (printable ASCII, 1-512 chars). Default "anyone-tools". */
  userAgent?: string;
}

/** Cap on a request body: alerts are a sentence, not an upload. */
export const MAX_REQUEST_BODY_BYTES = 8192;
const MAX_EXTRA_HEADERS = 16;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const HEADER_VALUE = /^[\x20-\x7e]{0,512}$/;
const RESERVED_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "user-agent", "accept"]);

/** Validates method, body and headers and builds the request bytes. Throws before any dial. */
function buildRequest(host: string, path: string, opts: HttpRequestOptions): string {
  const method = opts.method ?? "GET";
  if (method !== "GET" && method !== "POST") throw new Error(`unsupported method: ${JSON.stringify(String(method).slice(0, 20))}`);
  if (method === "GET" && opts.body !== undefined) throw new Error("a GET request cannot have a body");
  const body = opts.body ?? "";
  const bodyBytes = Buffer.byteLength(body, "utf8");
  if (bodyBytes > MAX_REQUEST_BODY_BYTES) throw new Error(`request body too large: ${bodyBytes} bytes`);
  const userAgent = opts.userAgent ?? "anyone-tools";
  if (userAgent.length === 0 || !HEADER_VALUE.test(userAgent)) throw new Error("invalid user agent");
  const extra = Object.entries(opts.headers ?? {});
  if (extra.length > MAX_EXTRA_HEADERS) throw new Error("too many request headers");
  let headerLines = "";
  let hasContentType = false;
  const seen = new Set<string>();
  for (const [name, value] of extra) {
    if (!HEADER_NAME.test(name)) throw new Error(`invalid header name: ${JSON.stringify(name.slice(0, 80))}`);
    if (RESERVED_HEADERS.has(name.toLowerCase())) throw new Error(`header cannot be overridden: ${name}`);
    if (seen.has(name.toLowerCase())) throw new Error(`header given twice: ${name}`);
    seen.add(name.toLowerCase());
    if (!HEADER_VALUE.test(value)) throw new Error(`invalid value for header ${name}`);
    if (name.toLowerCase() === "content-type") hasContentType = true;
    headerLines += `${name}: ${value}\r\n`;
  }
  if (method === "POST") {
    if (!hasContentType) headerLines += "Content-Type: text/plain; charset=utf-8\r\n";
    headerLines += `Content-Length: ${bodyBytes}\r\n`;
  }
  return (
    `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: ${userAgent}\r\nAccept: */*\r\n` +
    `${headerLines}Connection: close\r\n\r\n${body}`
  );
}

export function socksDial(proxy: { host: string; port: number } = { host: "127.0.0.1", port: 9050 }): Dial {
  return async (host, port, timeoutMs) => {
    const { socket } = await SocksClient.createConnection({
      proxy: { host: proxy.host, port: proxy.port, type: 5 },
      command: "connect",
      destination: { host, port },
      timeout: timeoutMs,
    });
    return socket;
  };
}

const CHUNK_SIZE = /^[0-9a-fA-F]{1,8}$/;

export function decodeChunked(buf: Buffer): Buffer {
  const out: Buffer[] = [];
  let i = 0;
  for (;;) {
    const nl = buf.indexOf("\r\n", i);
    if (nl < 0) throw new Error("bad chunked body: missing terminator");
    const token = buf.subarray(i, nl).toString("latin1").split(";")[0]!.trim();
    if (!CHUNK_SIZE.test(token)) throw new Error("bad chunk size");
    const size = parseInt(token, 16);
    if (size === 0) return Buffer.concat(out);
    const dataStart = nl + 2;
    const dataEnd = dataStart + size;
    if (dataEnd + 2 > buf.length || buf[dataEnd] !== 0x0d || buf[dataEnd + 1] !== 0x0a) {
      throw new Error("truncated chunk");
    }
    out.push(buf.subarray(dataStart, dataEnd));
    i = dataEnd + 2;
  }
}

const HOST = /^[a-z0-9.-]{1,253}$/;
const PATH_FORBIDDEN = /[\x00-\x20\x7f]/;
const STATUS_LINE = /^HTTP\/1\.[01] (\d{3})/;
const CRLF = Buffer.from("\r\n");
const HEADER_END = Buffer.from("\r\n\r\n");
/** Slack for chunk framing on top of maxBodyBytes while a chunked body is still encoded. */
const CHUNK_FRAMING_SLACK = 65_536;

interface Dialed {
  socket: Socket;
  /** An error emitted before the caller attached its own handler, if any. */
  early: Error | null;
  /** True if the socket closed before the caller attached its own close handler. */
  closed: boolean;
  /** Removes the temporary guard listeners. Call after attaching the real handlers. */
  release: () => void;
}

function dialWithin(p: Promise<Socket>, ms: number, host: string): Promise<Dialed> {
  return new Promise<Dialed>((resolve, reject) => {
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      reject(new Error(`timeout after ${ms}ms: ${host} (connect)`));
    }, ms);
    p.then(
      (socket) => {
        if (timedOut) socket.destroy();
        else {
          clearTimeout(t);
          const dialed: Dialed = {
            socket,
            early: null,
            closed: false,
            release: () => {
              socket.off("error", guard);
              socket.off("close", closeGuard);
            },
          };
          const guard = (e: Error) => {
            dialed.early = e;
          };
          const closeGuard = () => {
            dialed.closed = true;
          };
          socket.on("error", guard);
          socket.on("close", closeGuard);
          resolve(dialed);
        }
      },
      (e) => {
        if (timedOut) return;
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** GET with the same limits as httpRequest. Kept for existing callers. */
export function httpGet(dial: Dial, host: string, path: string, opts: HttpGetOptions): Promise<HttpResult> {
  return httpRequest(dial, host, path, { ...opts, method: "GET" });
}

/**
 * One HTTP/1.1 request on port 80 over `dial` (normally SOCKS to a .anyone host). Every response
 * limit is shared with httpGet: header cap, body cap, strict chunk parsing, Content-Length checks,
 * a single deadline that covers the dial, and guards for sockets that fail before handlers attach.
 */
export async function httpRequest(dial: Dial, host: string, path: string, opts: HttpRequestOptions): Promise<HttpResult> {
  if (!HOST.test(host)) throw new Error(`invalid host: ${JSON.stringify(host.slice(0, 300))}`);
  if (!path.startsWith("/") || PATH_FORBIDDEN.test(path)) {
    throw new Error(`invalid path: ${JSON.stringify(path.slice(0, 300))}`);
  }
  const request = buildRequest(host, path, opts);
  const maxHeaderBytes = opts.maxHeaderBytes ?? 16_384;
  const maxBodyBytes = opts.maxBodyBytes ?? 1_048_576;
  const started = performance.now();
  const deadline = started + opts.timeoutMs;
  const elapsed = () => Math.round(performance.now() - started);
  const dialed = await dialWithin(dial(host, 80, opts.timeoutMs), opts.timeoutMs, host);
  const { socket } = dialed;
  const remaining = Math.max(1, deadline - performance.now());

  return new Promise<HttpResult>((resolve, reject) => {
    // Bytes received until the header end is found. Bounded by maxHeaderBytes plus one data event.
    let head: Buffer = Buffer.alloc(0);
    let headerEnd = -1;
    let status: number | null = null;
    let chunked = false;
    let contentLength: number | null = null;
    const bodyChunks: Buffer[] = [];
    let bodyBytes = 0;
    let done = false;

    const finish = (err: Error | null, result?: HttpResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(result!);
    };
    const fail = (message: string) => finish(new Error(`${message}: ${host}`));

    const complete = () => {
      let body: Buffer = Buffer.concat(bodyChunks, bodyBytes);
      if (contentLength !== null && !chunked) body = body.subarray(0, contentLength);
      if (chunked) {
        try {
          body = decodeChunked(body);
        } catch (e) {
          return finish(e as Error);
        }
      }
      if (body.length > maxBodyBytes) return fail("response too large");
      finish(null, { status: status!, body: body.toString("utf8"), ms: elapsed() });
    };

    /** Parses the header block. Returns an error message, or null. */
    const parseHeaders = (block: string): string | null => {
      for (const line of block.split("\r\n").slice(1)) {
        const colon = line.indexOf(":");
        if (colon < 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (name === "transfer-encoding" && /chunked/i.test(value)) chunked = true;
        if (name === "content-length") {
          if (!/^\d{1,15}$/.test(value)) return "bad content-length";
          const n = Number(value);
          if (contentLength !== null && contentLength !== n) return "conflicting content-length";
          contentLength = n;
        }
      }
      return null;
    };

    const timer = setTimeout(() => finish(new Error(`timeout after ${opts.timeoutMs}ms: ${host}`)), remaining);

    socket.on("data", (buf: Buffer) => {
      if (done) return;
      if (headerEnd < 0) {
        const prev = head.length;
        head = prev === 0 ? buf : Buffer.concat([head, buf]);
        if (status === null) {
          const nl = head.indexOf(CRLF, Math.max(0, prev - 1));
          if (nl < 0 || nl > maxHeaderBytes) {
            if (head.length > maxHeaderBytes) return fail("status line too long");
            return;
          }
          const m = STATUS_LINE.exec(head.subarray(0, nl).toString("latin1"));
          if (!m) return fail("bad status line");
          status = Number(m[1]);
          if (!opts.readBody) return finish(null, { status, body: "", ms: elapsed() });
        }
        const he = head.indexOf(HEADER_END, Math.max(0, prev - 3));
        if (he < 0 || he > maxHeaderBytes) {
          if (head.length > maxHeaderBytes) return fail("headers too long");
          return;
        }
        headerEnd = he;
        const bad = parseHeaders(head.subarray(0, he).toString("latin1"));
        if (bad) return fail(bad);
        if (!chunked && contentLength !== null && contentLength > maxBodyBytes) return fail("response too large");
        buf = head.subarray(he + 4);
        head = Buffer.alloc(0);
      }

      if (buf.length > 0) {
        bodyChunks.push(buf);
        bodyBytes += buf.length;
      }
      if (!chunked && contentLength !== null) {
        if (bodyBytes >= contentLength) complete();
        return;
      }
      const rawCap = chunked ? maxBodyBytes + CHUNK_FRAMING_SLACK : maxBodyBytes;
      if (bodyBytes > rawCap) return fail("response too large");
    });

    socket.on("close", () => {
      if (done) return;
      if (status === null) return fail("connection closed before status line");
      if (headerEnd < 0) return fail("incomplete headers");
      if (!chunked && contentLength !== null && bodyBytes < contentLength) return fail("truncated body");
      complete();
    });

    socket.on("error", (e) => finish(e));
    dialed.release();
    if (dialed.early) return finish(dialed.early);
    if (dialed.closed || socket.destroyed) return fail("connection closed before status line");

    socket.write(request);
  });
}
