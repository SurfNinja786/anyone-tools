import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LogLevel } from "@anyone-tools/common";
import { LIVE_SIGNERS, type Dial } from "@anyone-tools/hosts-list";
import net, { type AddressInfo } from "node:net";
import { makeSignedDoc } from "../../../packages/hosts-list/test/helpers/sign";
import { LIST_TIMEOUT_MS, makeAnyoneNet, SITE_TIMEOUT_MS } from "../src/wire";

const ADDR = "c2ufao3nkeqk7mgdsferzbgtgpwsc36gzznyypqt46gyqz7bmd2aztqd.anyone";
const NOW = new Date("2026-11-27T12:00:00Z");
const doc = makeSignedDoc({
  mappings: [`mysite.anyone ${ADDR}`],
  published: new Date("2026-11-27T00:00:00Z"),
  validUntil: new Date("2026-11-28T00:00:00Z"),
});

let siteStatus = 200;
let listBody = doc.text;
let server: net.Server;
let port = 0;

beforeAll(async () => {
  server = net.createServer((sock) => {
    let buf = "";
    sock.on("error", () => {});
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      if (!buf.includes("\r\n\r\n")) return;
      const path = buf.split(" ")[1];
      const body = path === "/tld/anyone" ? listBody : "<p>site</p>";
      const status = path === "/tld/anyone" ? 200 : siteStatus;
      sock.end(`HTTP/1.1 ${status} X\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.close();
});

const direct: Dial = () =>
  new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
const broken: Dial = () => Promise.reject(new Error("Socks5 proxy rejected connection - HostUnreachable"));

function anyone(dial: Dial) {
  const logs: { level: LogLevel; msg: string }[] = [];
  const a = makeAnyoneNet(dial, { signers: [doc.signer], now: () => NOW, log: (level, msg) => logs.push({ level, msg }) });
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
});

describe("fetchList and networkCheck", () => {
  test("fetchList verifies the signed list", async () => {
    listBody = doc.text;
    const list = await anyone(direct).a.fetchList();
    expect(list.entries).toEqual([{ domain: "mysite.anyone", address: ADDR }]);
  });
  test("networkCheck is ok when the list verifies", async () => {
    listBody = doc.text;
    expect((await anyone(direct).a.networkCheck()).ok).toBe(true);
  });
  test("a tampered list still proves the network works, and is logged as a warning", async () => {
    listBody = doc.text.replace("mysite.anyone", "evilsite.anyone");
    const { a, logs } = anyone(direct);
    const r = await a.networkCheck();
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("digest");
    expect(logs.some((l) => l.level === "warn" && l.msg.includes("digest"))).toBe(true);
  });
  test("unreachable signers mean the network is down", async () => {
    const r = await anyone(broken).a.networkCheck();
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("HostUnreachable");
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
    const a = makeAnyoneNet(recording, { now: () => NOW });
    await a.probe(ADDR);
    expect(dials).toEqual([{ host: ADDR, timeoutMs: 60_000 }]);
    dials.length = 0;
    expect((await a.networkCheck()).ok).toBe(false);
    expect(dials).toEqual(LIVE_SIGNERS.map((host) => ({ host, timeoutMs: 30_000 })));
  });
});
