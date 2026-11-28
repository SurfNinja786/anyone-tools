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
  httpsGet(url: string, opts: { maxBytes: number; timeoutMs: number }): Promise<HttpsResponse>;
  /** Returns the HTTP status. The response body is discarded. */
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

export function requireHttps(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new NetError(`not a URL: ${url.slice(0, 200)}`);
  }
  if (u.protocol !== "https:") throw new NetError(`only HTTPS URLs are allowed: ${url.slice(0, 200)}`);
  return u;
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
      requireHttps(url);
      const res = await doFetch(url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
      if (res.url && !res.url.startsWith("https://")) {
        await res.body?.cancel();
        throw new NetError(`redirected away from HTTPS: ${res.url.slice(0, 200)}`);
      }
      return { status: res.status, body: await readCapped(res, maxBytes) };
    },
    async httpsPost(url, body, { headers, timeoutMs }) {
      requireHttps(url);
      const res = await doFetch(url, {
        method: "POST",
        body,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel();
      return res.status;
    },
    dial: opts.dial,
    tcpReachable,
  };
}
