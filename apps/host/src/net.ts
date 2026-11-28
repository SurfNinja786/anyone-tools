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
   * Like httpsGet (same redirect checks and one deadline), but a 200 body is streamed to `sink`
   * chunk by chunk instead of being held in memory. A body over `maxBytes` is aborted with a
   * NetError (the sink never gets more than `maxBytes`). Any other status is returned without
   * calling the sink. An error thrown by the sink is passed through unchanged.
   */
  httpsDownload(
    url: string,
    sink: (chunk: Uint8Array) => Promise<void>,
    opts: { maxBytes: number; timeoutMs: number },
  ): Promise<{ status: number; bytes: number }>;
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

/** Wraps an error thrown by a download sink, so the NetError mapping leaves it alone. */
class SinkFailure {
  constructor(readonly cause: unknown) {}
}

/**
 * GETs `url`, following up to MAX_REDIRECTS redirects itself with requireHttps on every hop.
 * Returns the final response (not a redirect) and its URL. `at.current` tracks the hop in
 * progress for error messages.
 */
async function getFollowing(doFetch: FetchLike, url: string, signal: AbortSignal, at: { current: URL }): Promise<Response> {
  for (let hop = 0; ; hop++) {
    const res = await doFetch(at.current.href, { redirect: "manual", signal });
    const location = res.headers.get("location");
    if (!REDIRECT_STATUSES.has(res.status) || location === null) return res;
    await res.body?.cancel();
    if (hop >= MAX_REDIRECTS) throw new NetError(`too many redirects (more than ${MAX_REDIRECTS}) from ${url.slice(0, 200)}`);
    let next: URL;
    try {
      next = new URL(location, at.current);
    } catch {
      throw new NetError(`bad redirect from ${at.current.host}: ${location.slice(0, 200)}`);
    }
    at.current = requireHttps(next);
  }
}

export function realNet(opts: { dial: Dial; fetchImpl?: FetchLike }): Net {
  const doFetch: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  return {
    async httpsGet(url, { maxBytes, timeoutMs }) {
      const at = { current: requireHttps(url) };
      const signal = AbortSignal.timeout(timeoutMs); // one deadline for every hop and the body
      try {
        const res = await getFollowing(doFetch, url, signal, at);
        return { status: res.status, body: await readCapped(res, maxBytes) };
      } catch (e) {
        throw asNetError(e, at.current, timeoutMs);
      }
    },
    async httpsDownload(url, sink, { maxBytes, timeoutMs }) {
      const at = { current: requireHttps(url) };
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const res = await getFollowing(doFetch, url, signal, at);
        if (res.status !== 200) {
          await res.body?.cancel();
          return { status: res.status, bytes: 0 };
        }
        const declared = res.headers.get("content-length");
        if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
          await res.body?.cancel();
          throw new NetError(`response too large: ${declared} bytes (limit ${maxBytes})`);
        }
        if (!res.body) return { status: 200, bytes: 0 };
        const reader = res.body.getReader();
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > maxBytes) {
            await reader.cancel();
            throw new NetError(`response too large: over ${maxBytes} bytes`);
          }
          try {
            await sink(value);
          } catch (e) {
            await reader.cancel().catch(() => {});
            throw new SinkFailure(e);
          }
        }
        return { status: 200, bytes: total };
      } catch (e) {
        if (e instanceof SinkFailure) throw e.cause;
        throw asNetError(e, at.current, timeoutMs);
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
