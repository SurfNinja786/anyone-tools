import type { Dial } from "@anyone-tools/hosts-list";
import { NetError, type HttpsResponse, type Net } from "../../src/net";

export interface FakeNet extends Net {
  gets: string[];
  posts: { url: string; body: string; headers: Record<string, string> }[];
  downloads: { url: string; maxBytes: number; timeoutMs: number }[];
}

const noDial: Dial = () => Promise.reject(new Error("no network in tests"));
const CHUNK = 65_536;

/**
 * A Net with scripted answers. Unscripted GETs return 404; unscripted POSTs return 200.
 * httpsDownload serves the same `get` script, streamed to the sink in 64 KiB chunks, and like
 * realNet aborts with a NetError once more than maxBytes would reach the sink. `download`
 * replaces that entirely, for failures part-way through.
 */
export function fakeNet(
  opts: {
    get?: (url: string) => HttpsResponse | Promise<HttpsResponse>;
    post?: (url: string, body: string, headers: Record<string, string>) => number | Promise<number>;
    download?: (url: string, sink: (chunk: Uint8Array) => Promise<void>) => Promise<{ status: number; bytes: number }>;
    /** Ports on 127.0.0.1 that are taken. */
    inUse?: number[];
    dial?: Dial;
  } = {},
): FakeNet {
  const gets: string[] = [];
  const posts: FakeNet["posts"] = [];
  const downloads: FakeNet["downloads"] = [];
  const get = async (url: string): Promise<HttpsResponse> => (opts.get ? opts.get(url) : { status: 404, body: new Uint8Array(0) });
  return {
    gets,
    posts,
    downloads,
    async httpsGet(url) {
      gets.push(url);
      return get(url);
    },
    async httpsDownload(url, sink, { maxBytes, timeoutMs }) {
      downloads.push({ url, maxBytes, timeoutMs });
      if (opts.download) return opts.download(url, sink);
      const r = await get(url);
      if (r.status !== 200) return { status: r.status, bytes: 0 };
      for (let off = 0; off < r.body.length; off += CHUNK) {
        if (Math.min(off + CHUNK, r.body.length) > maxBytes) throw new NetError(`response too large: over ${maxBytes} bytes`);
        await sink(r.body.subarray(off, off + CHUNK));
      }
      return { status: 200, bytes: r.body.length };
    },
    async httpsPost(url, body, { headers }) {
      posts.push({ url, body, headers });
      return opts.post ? opts.post(url, body, headers) : 200;
    },
    dial: opts.dial ?? noDial,
    async tcpReachable(host, port) {
      return host === "127.0.0.1" && (opts.inUse ?? []).includes(port);
    },
  };
}
