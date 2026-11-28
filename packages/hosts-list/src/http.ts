import net, { type Socket } from "node:net";
import { SocksClient } from "socks";

export type Dial = (host: string, port: number, timeoutMs: number) => Promise<Socket>;

export interface HttpGetOptions {
  timeoutMs: number;
  /** false: resolve as soon as the status line arrives and never read the body. */
  readBody: boolean;
  maxBodyBytes?: number;
}

export interface HttpResult {
  status: number;
  body: string;
  ms: number;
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

export async function httpGet(dial: Dial, host: string, path: string, opts: HttpGetOptions): Promise<HttpResult> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const socket = await dial(host, 80, opts.timeoutMs);
  const remaining = Math.max(1, opts.timeoutMs - elapsed());

  return new Promise<HttpResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let status: number | null = null;
    let done = false;

    const finish = (err: Error | null, result?: HttpResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(result!);
    };

    const timer = setTimeout(() => finish(new Error(`timeout after ${opts.timeoutMs}ms: ${host}`)), remaining);

    socket.on("data", (buf: Buffer) => {
      chunks.push(buf);
      size += buf.length;
      if (opts.maxBodyBytes !== undefined && size > opts.maxBodyBytes + 16_384) {
        return finish(new Error(`response too large from ${host}`));
      }
      if (status === null) {
        const all = Buffer.concat(chunks);
        const nl = all.indexOf("\r\n");
        if (nl < 0) return;
        const m = /^HTTP\/1\.[01] (\d{3})/.exec(all.subarray(0, nl).toString("latin1"));
        if (!m) return finish(new Error(`bad status line from ${host}`));
        status = Number(m[1]);
        if (!opts.readBody) return finish(null, { status, body: "", ms: elapsed() });
      }
    });

    socket.on("close", () => {
      if (done) return;
      if (status === null) return finish(new Error(`connection closed before status line: ${host}`));
      const all = Buffer.concat(chunks);
      const headerEnd = all.indexOf("\r\n\r\n");
      if (headerEnd < 0) return finish(new Error(`incomplete headers from ${host}`));
      const headers = all.subarray(0, headerEnd).toString("latin1").toLowerCase();
      let body: Buffer = all.subarray(headerEnd + 4);
      try {
        if (/\r\ntransfer-encoding:\s*chunked/.test(headers)) body = decodeChunked(body);
      } catch (e) {
        return finish(e as Error);
      }
      if (opts.maxBodyBytes !== undefined && body.length > opts.maxBodyBytes) {
        return finish(new Error(`response too large from ${host}`));
      }
      finish(null, { status, body: body.toString("utf8"), ms: elapsed() });
    });

    socket.on("error", (e) => finish(e));

    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: anyone-tools\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
    );
  });
}

export function tcpReachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(port, host);
    const t = setTimeout(() => {
      s.destroy();
      resolve(false);
    }, timeoutMs);
    s.once("connect", () => {
      clearTimeout(t);
      s.destroy();
      resolve(true);
    });
    s.once("error", () => {
      clearTimeout(t);
      resolve(false);
    });
  });
}
