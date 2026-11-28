import type { Dial } from "@anyone-tools/hosts-list";
import type { HttpsResponse, Net } from "../../src/net";

export interface FakeNet extends Net {
  gets: string[];
  posts: { url: string; body: string; headers: Record<string, string> }[];
}

const noDial: Dial = () => Promise.reject(new Error("no network in tests"));

/** A Net with scripted answers. Unscripted GETs return 404; unscripted POSTs return 200. */
export function fakeNet(
  opts: {
    get?: (url: string) => HttpsResponse | Promise<HttpsResponse>;
    post?: (url: string, body: string, headers: Record<string, string>) => number | Promise<number>;
    /** Ports on 127.0.0.1 that are taken. */
    inUse?: number[];
    dial?: Dial;
  } = {},
): FakeNet {
  const gets: string[] = [];
  const posts: FakeNet["posts"] = [];
  return {
    gets,
    posts,
    async httpsGet(url) {
      gets.push(url);
      return opts.get ? opts.get(url) : { status: 404, body: new Uint8Array(0) };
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
