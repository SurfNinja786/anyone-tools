import { tcpReachable, type Dial } from "@anyone-tools/hosts-list";

export interface HttpsResponse {
  status: number;
  body: Uint8Array;
}

/**
 * Every network effect except the Anyone-network helpers in wire.ts. Clearnet HTTPS is used only
 * for the apt key (setup), GitHub Releases (update) and a clearnet ntfy server (alerts).
 */
export interface Net {
  /**
   * Follows up to MAX_REDIRECTS redirects itself, checking every hop is HTTPS. `timeoutMs` covers
   * every hop and the body. Every failure (timeout, connection, redirect, size) is a NetError.
   */
  httpsGet(url: string, opts: { maxBytes: number; timeoutMs: number }): Promise<HttpsResponse>;
  /**
   * Returns the HTTP status. The response body is discarded; redirects are refused. The body is
   * at most MAX_POST_BODY_BYTES bytes. Every failure is a NetError.
   */
  httpsPost(url: string, body: string, opts: { headers: Record<string, string>; timeoutMs: number }): Promise<number>;
  /** TCP streams to .anyone hosts through anon's SOCKS port. */
  dial: Dial;
  tcpReachable(host: string, port: number, timeoutMs: number): Promise<boolean>;
}

export class NetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetError";
  }
}

export const MAX_REDIRECTS = 5;
/** Alerts are a sentence, not an upload. */
export const MAX_POST_BODY_BYTES = 8192;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function requireHttps(url: string | URL): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new NetError(`not a URL: ${String(url).slice(0, 200)}`);
  }
  if (u.protocol !== "https:") throw new NetError(`only HTTPS URLs are allowed: ${u.href.slice(0, 200)}`);
  return u;
}

/** Turns fetch's errors (TimeoutError, AbortError, TypeError) into a NetError naming the host. */
function asNetError(e: unknown, url: URL, timeoutMs: number): NetError {
  if (e instanceof NetError) return e;
  const name = (e as { name?: unknown })?.name;
  if (name === "TimeoutError" || name === "AbortError") return new NetError(`timed out after ${timeoutMs} ms: ${url.host}`);
  return new NetError(`request to ${url.host} failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
}

/** Reads a response body, failing as soon as it exceeds maxBytes. */
export async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = res.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await res.body?.cancel();
    throw new NetError(`response too large: ${declared} bytes (limit ${maxBytes})`);
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new NetError(`response too large: over ${maxBytes} bytes`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function realNet(opts: { dial: Dial; fetchImpl?: FetchLike }): Net {
  const doFetch: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  return {
    async httpsGet(url, { maxBytes, timeoutMs }) {
      let current = requireHttps(url);
      const signal = AbortSignal.timeout(timeoutMs); // one deadline for every hop and the body
      try {
        for (let hop = 0; ; hop++) {
          const res = await doFetch(current.href, { redirect: "manual", signal });
          const location = res.headers.get("location");
          if (!REDIRECT_STATUSES.has(res.status) || location === null) {
            return { status: res.status, body: await readCapped(res, maxBytes) };
          }
          await res.body?.cancel();
          if (hop >= MAX_REDIRECTS) throw new NetError(`too many redirects (more than ${MAX_REDIRECTS}) from ${url.slice(0, 200)}`);
          let next: URL;
          try {
            next = new URL(location, current);
          } catch {
            throw new NetError(`bad redirect from ${current.host}: ${location.slice(0, 200)}`);
          }
          current = requireHttps(next);
        }
      } catch (e) {
        throw asNetError(e, current, timeoutMs);
      }
    },
    async httpsPost(url, body, { headers, timeoutMs }) {
      const u = requireHttps(url);
      const size = Buffer.byteLength(body, "utf8");
      if (size > MAX_POST_BODY_BYTES) throw new NetError(`request body too large: ${size} bytes (limit ${MAX_POST_BODY_BYTES})`);
      try {
        const res = await doFetch(u.href, {
          method: "POST",
          body,
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
        await res.body?.cancel();
        return res.status;
      } catch (e) {
        throw asNetError(e, u, timeoutMs);
      }
    },
    dial: opts.dial,
    tcpReachable,
  };
}
