import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { join } from "node:path";
import { LIVE_SIGNERS, type Dial } from "@anyone-tools/hosts-list";
import type { StatusConfig } from "../src/config";
import { StatusDb } from "../src/db";
import { runRound } from "../src/round";
import { buildDeps } from "../src/wire";

// The real signed list from LIVE_SIGNERS[0]; it verifies at NOW (published 2026-11-27 23:25:34).
const FIXTURE = readFileSync(join(import.meta.dir, "../../../packages/hosts-list/test/fixtures/hosts-2026-11-27.txt"), "utf8");
const NOW = Date.parse("2026-11-28T00:00:00Z");

const SIGNER = LIVE_SIGNERS[0];
const ADDR_A = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone"; // anondrop.anyone
const ADDR_B = "sovzswxhl3hfchhkle5hpr7pvv5gz5glhvgl5lnqw4vcllsfncmu7bad.anyone"; // vps-directory.anyone
const ADDR_C = "2ddeukfs4rfnnmzm2dvjgnqui5labcyzgxzpdyfrkfcwfyd6hgw323ad.anyone"; // testingfor.anyone
const ADDR_D = "hnsywhyh3zvvqzkmum7b3fxueii3bueeqjbwkfpngcqktxmubedrf5yd.anyone"; // dns-stage-1.anyone.anyone

/** One raw TCP server per scripted behaviour. Each reads the request line, then acts. */
function server(onRequest: (sock: net.Socket, requestLine: string) => void): net.Server {
  return net.createServer((sock) => {
    let buf = "";
    sock.on("error", () => {});
    sock.on("data", function onData(d) {
      buf += d.toString("latin1");
      if (!buf.includes("\r\n\r\n")) return;
      sock.off("data", onData);
      onRequest(sock, buf.split("\r\n")[0]!);
    });
  });
}

const servers = {
  // The signer serves the fixture at /tld/anyone. Its address is also listed as
  // dns-live-1.anyone.anyone, so a probe of "/" lands here too and gets a 200.
  signer: server((sock, line) => {
    const body = line.startsWith("GET /tld/anyone ") ? FIXTURE : "ok";
    sock.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  }),
  ok: server((sock) => sock.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")),
  slow404: server((sock) => {
    setTimeout(() => sock.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"), 100);
  }),
  silent: server(() => {}),
};
const ports: Record<string, number> = {};
const silentSockets: net.Socket[] = [];

beforeAll(async () => {
  servers.silent.on("connection", (s) => silentSockets.push(s));
  for (const [name, s] of Object.entries(servers)) {
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    ports[name] = (s.address() as AddressInfo).port;
  }
});

afterAll(() => {
  for (const s of silentSockets) s.destroy();
  for (const s of Object.values(servers)) s.close();
});

const route: Record<string, keyof typeof servers> = {
  [SIGNER]: "signer",
  [ADDR_A]: "ok",
  [ADDR_C]: "slow404",
  [ADDR_D]: "silent",
};

/** Stands in for the SOCKS proxy: connects scripted hosts to their local server; rejects the rest (B included). */
const dial: Dial = (host) => {
  const name = route[host];
  if (!name) return Promise.reject(new Error(`socks: host unreachable: ${host}`));
  return new Promise((resolve, reject) => {
    const s = net.connect(ports[name]!, "127.0.0.1");
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
};

const cfg: StatusConfig = {
  socksHost: "127.0.0.1",
  socksPort: 9050,
  dbPath: ":memory:",
  outDir: "/nonexistent",
  intervalMs: 300_000,
  siteTimeoutMs: 300,
  listTimeoutMs: 2_000,
  concurrency: 4,
};

describe("integration: buildDeps + runRound with a scripted network", () => {
  test("fetches the real signed list, probes every site, records and renders", async () => {
    const db = new StatusDb(":memory:");
    const files = new Map<string, string>();
    const logs: string[] = [];
    const deps = buildDeps(cfg, {
      dial,
      db,
      log: (level, msg) => logs.push(`${level}: ${msg}`),
      write: async (name, content) => {
        files.set(name, content);
      },
      now: () => NOW,
      socksReachable: async () => true,
    });

    const t0 = performance.now();
    const model = await runRound(deps);
    expect(performance.now() - t0).toBeLessThan(5_000);

    expect(model.checkerState).toBe("ok");
    const checks = db.checksSince(0);
    expect(checks.length).toBe(11);
    expect(new Set(checks.map((c) => c.domain)).size).toBe(11);
    const by = Object.fromEntries(checks.map((c) => [c.domain, c]));

    expect(by["anondrop.anyone"]).toMatchObject({ up: true, httpStatus: 200 });
    expect(by["testingfor.anyone"]).toMatchObject({ up: true, httpStatus: 404 });
    expect(by["vps-directory.anyone"]).toMatchObject({ up: false, httpStatus: null });
    expect(by["dns-stage-1.anyone.anyone"]).toMatchObject({ up: false, httpStatus: null });
    expect(by["dns-live-1.anyone.anyone"]).toMatchObject({ up: true, httpStatus: 200 }); // shares the signer's address
    expect(checks.filter((c) => c.up).length).toBe(3);

    const json = JSON.parse(files.get("status.json")!);
    expect(json.checker_state).toBe("ok");
    expect(json.sites.length).toBe(11);
    expect(files.get("index.html")).toContain("anondrop.anyone");
    expect(logs).toContain("info: checked 11 sites: 3 up");
    expect(logs.some((l) => l.startsWith("error:"))).toBe(false);
  });
});
