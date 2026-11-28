import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LIVE_SIGNERS, type Dial } from "@anyone-tools/hosts-list";
import { createServer, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import {
  ALERT_ATTEMPTS,
  ALERT_USER_AGENT,
  AlertError,
  alertWarning,
  DEFAULT_ALERT_SERVER,
  DOWN_ALERT,
  HTTPS_TIMEOUT_MS,
  newTopic,
  NTFY_SH_WARNING,
  parseAlertServer,
  sendAlert,
  SERVER_ALERT,
  SOCKS_TIMEOUT_MS,
  subscribeUrl,
  TEST_ALERT,
} from "../src/alerts";
import { NetError } from "../src/net";
import { TOPIC_PATTERN } from "../src/state";
import { fakeNet } from "./helpers/fake-net";

const HS = LIVE_SIGNERS[1];
const TOPIC = "abcdefghijklmnopqrstuvwx";

describe("parseAlertServer", () => {
  test("the default is ntfy.sh over HTTPS", () => {
    expect(DEFAULT_ALERT_SERVER).toBe("https://ntfy.sh");
    expect(parseAlertServer(DEFAULT_ALERT_SERVER)).toEqual({ kind: "https", origin: "https://ntfy.sh", host: "ntfy.sh" });
  });
  test("a custom clearnet server keeps its port", () => {
    expect(parseAlertServer("https://ntfy.example.org:8443/")).toEqual({ kind: "https", origin: "https://ntfy.example.org:8443", host: "ntfy.example.org" });
  });
  test("a .anyone server goes through SOCKS", () => {
    expect(parseAlertServer(`http://${HS}`)).toEqual({ kind: "socks", host: HS });
    expect(parseAlertServer(`http://${HS.toUpperCase()}:80/`)).toEqual({ kind: "socks", host: HS });
  });
  const bad: [string, RegExp][] = [
    ["http://ntfy.example.org", /https:\/\//],
    [`https://${HS}`, /http:\/\//],
    [`http://${HS}:8080`, /port 80/],
    ["http://mysite.anyone", /56-character/],
    ["https://user:pw@ntfy.sh", /user name or password/],
    ["https://ntfy.sh/mytopic", /no path/],
    ["https://ntfy.sh/?x=1", /no path/],
    ["ftp://ntfy.sh", /https:\/\//],
    ["not a url", /not a URL/],
  ];
  for (const [raw, why] of bad) test(`refuses ${raw}`, () => expect(() => parseAlertServer(raw)).toThrow(why));
});

describe("alertWarning", () => {
  test("ntfy.sh: IP, timing and linkability, and the .anyone way out", () => {
    expect(NTFY_SH_WARNING).toBe(
      "ntfy.sh will see this server's IP address, and can see when your site goes down, which could let it link this server to your site. " +
        "Visitors still cannot see your IP. To avoid this, use a ntfy server with a .anyone address.",
    );
    expect(alertWarning(parseAlertServer("https://ntfy.sh"))).toBe(NTFY_SH_WARNING);
  });
  test("another clearnet server gets the same warning with its own name", () => {
    expect(alertWarning(parseAlertServer("https://ntfy.example.org"))).toBe(NTFY_SH_WARNING.replace("ntfy.sh", "ntfy.example.org"));
  });
  test("a .anyone server needs no warning", () => {
    expect(alertWarning(parseAlertServer(`http://${HS}`))).toBeNull();
  });
});

describe("newTopic", () => {
  test("24 lowercase letters and digits from the crypto RNG", () => {
    const t = newTopic();
    expect(t).toMatch(TOPIC_PATTERN);
    expect(newTopic()).not.toBe(t);
  });
  test("rejection sampling: bytes 252-255 are skipped, others map mod 36", () => {
    const bytes = [255, 252, 0, 25, 26, 35, 36, 251, ...Array(30).fill(1)];
    const t = newTopic((n) => Uint8Array.from(bytes.splice(0, n)));
    expect(t).toBe("az09a9" + "b".repeat(18)); // 0→a 25→z 26→0 35→9 36→a 251→9, then 1→b
  });
  test("an RNG that never yields usable bytes fails instead of looping forever", () => {
    expect(() => newTopic((n) => new Uint8Array(n).fill(255))).toThrow(AlertError);
  });
});

describe("subscribeUrl", () => {
  test("server plus topic", () => {
    expect(subscribeUrl({ enabled: true, server: "https://ntfy.sh", topic: TOPIC })).toBe(`https://ntfy.sh/${TOPIC}`);
    expect(subscribeUrl({ enabled: true, server: `http://${HS}`, topic: TOPIC })).toBe(`http://${HS}/${TOPIC}`);
  });
});

describe("alert text", () => {
  const FORBIDDEN = /anon|nginx|anyone|\.anyone|site/i;
  test("one generic message for every alert, the test alert included", () => {
    expect(SERVER_ALERT).toEqual({ title: "Server alert", body: "Your server needs attention. Log in and check its status." });
    expect(DOWN_ALERT).toEqual(SERVER_ALERT);
    expect(TEST_ALERT).toEqual(SERVER_ALERT);
  });
  test("never names the software, the network or the site", () => {
    for (const m of [DOWN_ALERT, TEST_ALERT]) {
      expect(m.title + m.body).not.toMatch(FORBIDDEN);
      expect(m.title).toMatch(/^[\x20-\x7e]+$/); // safe as an HTTP header
    }
  });
  test("the User-Agent is pinned and generic", () => {
    expect(ALERT_USER_AGENT).toBe("ntfy");
    expect(ALERT_USER_AGENT).not.toMatch(FORBIDDEN);
  });
});

describe("sendAlert over HTTPS", () => {
  test("POSTs the body to server/topic with a Title header", async () => {
    const n = fakeNet({ post: () => 200 });
    await sendAlert(n, { enabled: true, server: "https://ntfy.sh", topic: TOPIC }, DOWN_ALERT);
    expect(n.posts).toEqual([
      { url: `https://ntfy.sh/${TOPIC}`, body: DOWN_ALERT.body, headers: { Title: DOWN_ALERT.title, "User-Agent": "ntfy" } },
    ]);
    const sent = JSON.stringify(n.posts);
    expect(sent.replace(TOPIC, "")).not.toMatch(/anon|nginx|anyone/i);
  });
  test("a non-2xx answer is an AlertError", async () => {
    const n = fakeNet({ post: () => 429 });
    await expect(sendAlert(n, { enabled: true, server: "https://ntfy.sh", topic: TOPIC }, TEST_ALERT)).rejects.toThrow(/HTTP 429/);
  });
  test("a missing topic fails before any network use", async () => {
    const n = fakeNet();
    await expect(sendAlert(n, { enabled: true, server: "https://ntfy.sh", topic: "" }, TEST_ALERT)).rejects.toThrow(AlertError);
    expect(n.posts).toEqual([]);
  });
});

describe("sendAlert over SOCKS", () => {
  let server: Server;
  let port = 0;
  const seen: { method?: string; url?: string; title?: string; ua?: string; body: string }[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({
          method: req.method,
          url: req.url,
          title: req.headers["title"] as string,
          ua: req.headers["user-agent"],
          body: Buffer.concat(chunks).toString(),
        });
        res.writeHead(200, { "Content-Length": "2" });
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
  });

  test("POSTs through the dial to the hidden service; HTTPS is never used", async () => {
    const dialed: string[] = [];
    const dial: Dial = (host) =>
      new Promise((resolve, reject) => {
        dialed.push(host);
        const s = net.connect(port, "127.0.0.1");
        s.once("connect", () => resolve(s));
        s.once("error", reject);
      });
    const n = fakeNet({ dial });
    await sendAlert(n, { enabled: true, server: `http://${HS}`, topic: TOPIC }, TEST_ALERT);
    expect(dialed).toEqual([HS]);
    expect(n.posts).toEqual([]);
    expect(seen).toEqual([{ method: "POST", url: `/${TOPIC}`, title: TEST_ALERT.title, ua: "ntfy", body: TEST_ALERT.body }]);
  });
});

describe("sendAlert retries once on a network failure", () => {
  const CFG = { enabled: true, server: "https://ntfy.sh", topic: TOPIC };
  test(`${ALERT_ATTEMPTS} attempts in all`, () => {
    expect(ALERT_ATTEMPTS).toBe(2);
    expect(HTTPS_TIMEOUT_MS).toBe(30_000);
    expect(SOCKS_TIMEOUT_MS).toBe(60_000);
  });
  test("a NetError, then success", async () => {
    let n = 0;
    const net = fakeNet({
      post: () => {
        if (n++ === 0) throw new NetError("timed out after 30000 ms: ntfy.sh");
        return 200;
      },
    });
    await sendAlert(net, CFG, DOWN_ALERT);
    expect(net.posts.length).toBe(2);
  });
  test("two NetErrors are an AlertError with the sanitised reason", async () => {
    const net = fakeNet({
      post: () => {
        throw new NetError("request to ntfy.sh failed: refused\x1b[2J");
      },
    });
    const err = await sendAlert(net, CFG, DOWN_ALERT).catch((e) => e);
    expect(err).toBeInstanceOf(AlertError);
    expect(err.message).toContain("could not reach the ntfy server");
    expect(err.message).toContain("refused\\x1b[2J");
    expect(net.posts.length).toBe(2);
  });
  test("an HTTP error answer is not retried", async () => {
    const net = fakeNet({ post: () => 500 });
    await expect(sendAlert(net, CFG, DOWN_ALERT)).rejects.toThrow(/HTTP 500/);
    expect(net.posts.length).toBe(1);
  });
  test("anything but a NetError is not retried", async () => {
    const net = fakeNet({
      post: () => {
        throw new TypeError("bug");
      },
    });
    await expect(sendAlert(net, CFG, DOWN_ALERT)).rejects.toThrow(TypeError);
    expect(net.posts.length).toBe(1);
  });
  test("over SOCKS: a failed dial is retried once, then an AlertError", async () => {
    const dialed: string[] = [];
    const dial: Dial = (host) => {
      dialed.push(host);
      return Promise.reject(new Error("Socks5 proxy rejected connection - HostUnreachable"));
    };
    const net = fakeNet({ dial });
    const err = await sendAlert(net, { enabled: true, server: `http://${HS}`, topic: TOPIC }, DOWN_ALERT).catch((e) => e);
    expect(err).toBeInstanceOf(AlertError);
    expect(err.message).toContain("HostUnreachable");
    expect(dialed).toEqual([HS, HS]);
    expect(net.posts).toEqual([]);
  });
});
