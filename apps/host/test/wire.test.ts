import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LogLevel } from "@anyone-tools/common";
import { LIVE_SIGNERS, type Dial } from "@anyone-tools/hosts-list";
import net, { type AddressInfo } from "node:net";
import { makeSignedDoc } from "../../../packages/hosts-list/test/helpers/sign";
import { TIMEOUTS } from "../src/system/timeouts";
import {
  hostAnyoneNet,
  LIST_TIMEOUT_MS,
  localClientChecks,
  makeAnyoneNet,
  SITE_TIMEOUT_MS,
  SOCKS_CHECK_TIMEOUT_MS,
  SOCKS_HOST,
  SOCKS_PORT,
  type LocalClientChecks,
} from "../src/wire";
import { fakeNet } from "./helpers/fake-net";
import { FakeSys } from "./helpers/fake-sys";

const ADDR = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone";
const NOW = new Date("2026-11-27T12:00:00Z");
const doc = makeSignedDoc({
  mappings: [`mysite.anyone ${ADDR}`],
  published: new Date("2026-11-27T00:00:00Z"),
  validUntil: new Date("2026-11-28T00:00:00Z"),
});

let siteStatus = 200;
let listStatus = 200;
let listBody = doc.text;
let server: net.Server;
let port = 0;
/** Sends a status line, then nothing: no headers end, no body, no close. */
let stall: net.Server;
let stallPort = 0;
const stalled: net.Socket[] = [];

beforeAll(async () => {
  server = net.createServer((sock) => {
    let buf = "";
    sock.on("error", () => {});
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      if (!buf.includes("\r\n\r\n")) return;
      const path = buf.split(" ")[1];
      const body = path === "/tld/anyone" ? listBody : "<p>site</p>";
      const status = path === "/tld/anyone" ? listStatus : siteStatus;
      sock.end(`HTTP/1.1 ${status} X\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
  stall = net.createServer((sock) => {
    stalled.push(sock);
    sock.on("error", () => {});
    sock.once("data", () => sock.write("HTTP/1.1 200 OK\r\n"));
  });
  await new Promise<void>((r) => stall.listen(0, "127.0.0.1", () => r()));
  stallPort = (stall.address() as AddressInfo).port;
});
afterAll(() => {
  for (const s of stalled) s.destroy();
  server.close();
  stall.close();
});

const dialTo =
  (p: () => number): Dial =>
  () =>
    new Promise((resolve, reject) => {
      const s = net.connect(p(), "127.0.0.1");
      s.once("connect", () => resolve(s));
      s.once("error", reject);
    });
const direct = dialTo(() => port);
const broken: Dial = () => Promise.reject(new Error("Socks5 proxy rejected connection - HostUnreachable"));
const healthy: LocalClientChecks = { socksReachable: async () => true, anonState: async () => "active" };

function anyone(dial: Dial, local: LocalClientChecks = healthy) {
  const logs: { level: LogLevel; msg: string }[] = [];
  const a = makeAnyoneNet(dial, { local, signers: [doc.signer], now: () => NOW, log: (level, msg) => logs.push({ level, msg }) });
  return { a, logs };
}

describe("probe", () => {
  test("any status below 500 is up, with the status in the detail", async () => {
    siteStatus = 404;
    const p = await anyone(direct).a.probe(ADDR);
    expect(p.up).toBe(true);
    expect(p.detail).toMatch(/^HTTP 404 in \d+ ms$/);
  });
  test("a 5xx is down", async () => {
    siteStatus = 502;
    expect((await anyone(direct).a.probe(ADDR)).up).toBe(false);
  });
  test("a dial error is down, with the reason", async () => {
    expect(await anyone(broken).a.probe(ADDR)).toEqual({ up: false, detail: "Socks5 proxy rejected connection - HostUnreachable" });
  });
  test("a server that sends its status line and then stalls is up at once (only the status line is read)", async () => {
    const started = performance.now();
    const p = await anyone(dialTo(() => stallPort)).a.probe(ADDR);
    expect(p.up).toBe(true);
    expect(p.detail).toMatch(/^HTTP 200 in \d+ ms$/);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("fetchList and networkCheck", () => {
  test("fetchList verifies the signed list", async () => {
    listBody = doc.text;
    listStatus = 200;
    const list = await anyone(direct).a.fetchList();
    expect(list.entries).toEqual([{ domain: "mysite.anyone", address: ADDR }]);
  });
  test("networkCheck is ok when the list verifies", async () => {
    listBody = doc.text;
    listStatus = 200;
    expect((await anyone(direct).a.networkCheck()).state).toBe("ok");
  });
  test("a tampered list still proves the network works, and is logged as a warning", async () => {
    listBody = doc.text.replace("mysite.anyone", "evilsite.anyone");
    listStatus = 200;
    const { a, logs } = anyone(direct);
    const r = await a.networkCheck();
    expect(r.state).toBe("ok");
    expect(r.detail).toContain("digest");
    expect(logs.some((l) => l.level === "warn" && l.msg.includes("digest"))).toBe(true);
  });
  test("a signer that answers with any HTTP status (here 503) proves the network works", async () => {
    listBody = "busy";
    listStatus = 503;
    const r = await anyone(direct).a.networkCheck();
    expect(r).toEqual({ state: "ok", detail: "a signer answered (HTTP 503), so the network works; its list was not usable" });
    listStatus = 200;
    listBody = doc.text;
  });
  test("unreachable signers with a healthy local client mean the network is down", async () => {
    const r = await anyone(broken).a.networkCheck();
    expect(r.state).toBe("network");
    expect(r.detail).toContain("HostUnreachable");
  });
});

describe("local-client faults", () => {
  test("SOCKS refused: a local fault, and no signer is dialed", async () => {
    let dialed = 0;
    const counting: Dial = () => (dialed++, Promise.reject(new Error("x")));
    const r = await anyone(counting, { socksReachable: async () => false, anonState: async () => "active" }).a.networkCheck();
    expect(r).toEqual({ state: "local", detail: "anon's SOCKS port 127.0.0.1:9050 refuses connections" });
    expect(dialed).toBe(0);
  });
  test("anon@default failed or inactive: a local fault", async () => {
    for (const state of ["failed", "inactive", "unknown"]) {
      const r = await anyone(direct, { socksReachable: async () => true, anonState: async () => state }).a.networkCheck();
      expect(r).toEqual({ state: "local", detail: `anon@default is ${state}` });
    }
  });
  for (const state of ["activating", "reloading"]) {
    test(`anon@default ${state}: not a fault; the hosts-list check decides`, async () => {
      listBody = doc.text;
      listStatus = 200;
      const ok = await anyone(direct, { socksReachable: async () => true, anonState: async () => state }).a.networkCheck();
      expect(ok.state).toBe("ok");
      const down = await anyone(broken, { socksReachable: async () => true, anonState: async () => state }).a.networkCheck();
      expect(down.state).toBe("network");
    });
  }
  test("a check that throws counts as a local fault", async () => {
    const r = await anyone(direct, {
      socksReachable: async () => true,
      anonState: async () => {
        throw new Error("spawn EPERM");
      },
    }).a.networkCheck();
    expect(r).toEqual({ state: "local", detail: "anon@default is unknown (spawn EPERM)" });
  });
  test("localClientChecks: tcpReachable on 127.0.0.1:9050 with 3 s, and systemctl is-active anon@default", async () => {
    expect([SOCKS_HOST, SOCKS_PORT, SOCKS_CHECK_TIMEOUT_MS]).toEqual(["127.0.0.1", 9050, 3_000]);
    const sys = new FakeSys().onExec((_c, args) => (args[1] === "anon@default" ? { code: 3, stdout: "failed\n", stderr: "" } : undefined));
    const reach: [string, number, number][] = [];
    const n = fakeNet();
    n.tcpReachable = async (h, p, ms) => (reach.push([h, p, ms]), false);
    const c = localClientChecks(sys, n);
    expect(await c.socksReachable()).toBe(false);
    expect(reach).toEqual([["127.0.0.1", 9050, 3_000]]);
    expect(await c.anonState()).toBe("failed");
    expect(sys.calls[0]).toMatchObject({ cmd: "systemctl", args: ["is-active", "anon@default"], opts: { timeoutMs: TIMEOUTS.systemctlQuery } });
  });
});

describe("deadlines (part of the watchdog's worst-case sum)", () => {
  test("the probe dials with 60 s; the list tries each pinned signer in turn with 30 s each", async () => {
    expect(SITE_TIMEOUT_MS).toBe(60_000);
    expect(LIST_TIMEOUT_MS).toBe(30_000);
    const dials: { host: string; timeoutMs: number }[] = [];
    const recording: Dial = (host, _port, timeoutMs) => {
      dials.push({ host, timeoutMs });
      return Promise.reject(new Error("unreachable"));
    };
    const a = makeAnyoneNet(recording, { local: healthy, now: () => NOW });
    await a.probe(ADDR);
    expect(dials).toEqual([{ host: ADDR, timeoutMs: 60_000 }]);
    dials.length = 0;
    expect((await a.networkCheck()).state).toBe("network");
    expect(dials).toEqual(LIVE_SIGNERS.map((host) => ({ host, timeoutMs: 30_000 })));
  });
});

describe("hostAnyoneNet: the wiring commands use", () => {
  test("dials through net.dial and runs the real local checks first", async () => {
    let dialed = 0;
    const n = fakeNet({
      dial: () => {
        dialed++;
        return Promise.reject(new Error("unreachable"));
      },
    });
    const sys = new FakeSys().onExec((_c, args) => (args[0] === "is-active" ? { code: 0, stdout: "active\n", stderr: "" } : undefined));
    // SOCKS port 9050 not reachable: a local fault, no signer dialed
    expect(await hostAnyoneNet(sys, n).networkCheck()).toEqual({ state: "local", detail: "anon's SOCKS port 127.0.0.1:9050 refuses connections" });
    expect(dialed).toBe(0);
    // reachable and active: the signers are dialed through net.dial
    n.tcpReachable = async () => true;
    expect((await hostAnyoneNet(sys, n).networkCheck()).state).toBe("network");
    expect(dialed).toBe(LIVE_SIGNERS.length);
    expect(sys.commands()).toEqual(["systemctl is-active anon@default"]);
  });
});
