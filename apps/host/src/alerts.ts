import { sanitizeLogLine } from "@anyone-tools/common";
import { httpRequest, isValidAddress } from "@anyone-tools/hosts-list";
import { NetError, type Net } from "./net";
import { TOPIC_PATTERN, type AlertsConfig } from "./state";

export const DEFAULT_ALERT_SERVER = "https://ntfy.sh";
/** The warning for a clearnet ntfy server, with its host name in place of HOST. */
const CLEARNET_WARNING =
  "HOST will see this server's IP address, and can see when your site goes down, which could let it link this server to your site. " +
  "Visitors still cannot see your IP. To avoid this, use a ntfy server with a .anyone address.";
/** Shown before alerts are turned on with the default server, and before a test alert to it. */
export const NTFY_SH_WARNING = CLEARNET_WARNING.replace("HOST", "ntfy.sh");
export const TOPIC_LENGTH = 24;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
/** Per attempt, direct to a clearnet ntfy server. */
export const HTTPS_TIMEOUT_MS = 30_000;
/** Per attempt, through anon to a .anyone ntfy server (building the circuit takes a while). */
export const SOCKS_TIMEOUT_MS = 60_000;
/**
 * One try plus one retry on a network failure; an HTTP error answer is not retried. A retry can
 * deliver a duplicate: the first POST may have reached the server before its answer was lost.
 */
export const ALERT_ATTEMPTS = 2;
/**
 * Sent on both routes instead of Bun's default ("Bun/<version>") or hosts-list's "anyone-tools",
 * which would tell the ntfy server what software this server runs. "ntfy" is what ntfy's own
 * clients send (with a version we leave out), so it blends in with ordinary publishers; a fake
 * browser string would stand out, since nothing else about the request looks like a browser.
 */
export const ALERT_USER_AGENT = "ntfy";

export interface AlertMessage {
  title: string;
  body: string;
}

/**
 * Every alert, the test alert included, is this one generic message. It never names the site, the
 * network or the software (anon, nginx, anyone-host), so a clearnet ntfy server learns nothing
 * from it beyond "this IP has a server that sends alerts".
 */
export const SERVER_ALERT: AlertMessage = {
  title: "Server alert",
  body: "Your server needs attention. Log in and check its status.",
};
export const DOWN_ALERT: AlertMessage = SERVER_ALERT;
export const TEST_ALERT: AlertMessage = SERVER_ALERT;

export type AlertRoute = { kind: "https"; origin: string; host: string } | { kind: "socks"; host: string };

export class AlertError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlertError";
  }
}

/** A clearnet server must be https://; a .anyone server must be http://<56-char address>[:80]. No path. */
export function parseAlertServer(raw: string): AlertRoute {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new AlertError(`not a URL: ${sanitizeLogLine(raw.slice(0, 200))}`);
  }
  if (u.username || u.password) throw new AlertError("the server URL must not contain a user name or password");
  if (u.search || u.hash || u.pathname !== "/") {
    throw new AlertError("give only the server, like https://ntfy.example.org (no path; anyone-host picks the topic)");
  }
  const host = u.hostname.toLowerCase();
  if (host.endsWith(".anyone")) {
    if (u.protocol !== "http:") {
      throw new AlertError("a .anyone server is reached with http:// through the Anyone network, which already encrypts it end to end");
    }
    if (u.port !== "") throw new AlertError("a .anyone ntfy server must use port 80");
    if (!isValidAddress(host)) {
      throw new AlertError("give the server's full 56-character .anyone address; short names are not supported for alerts yet");
    }
    return { kind: "socks", host };
  }
  if (u.protocol !== "https:") throw new AlertError("a normal (non-.anyone) server must use https://");
  return { kind: "https", origin: u.origin, host };
}

/** The privacy warning to show before turning alerts on, or null when the server is a .anyone address. */
export function alertWarning(route: AlertRoute): string | null {
  if (route.kind === "socks") return null;
  return CLEARNET_WARNING.replace("HOST", route.host);
}

/** 24 chars from [a-z0-9] by rejection sampling over a crypto RNG (no modulo bias). */
export function newTopic(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  let out = "";
  for (let round = 0; round < 100 && out.length < TOPIC_LENGTH; round++) {
    for (const b of random(32)) {
      if (b < 252 && out.length < TOPIC_LENGTH) out += ALPHABET[b % 36];
    }
  }
  if (out.length < TOPIC_LENGTH) throw new AlertError("the random number generator returned unusable data");
  return out;
}

/** The URL to subscribe to in the ntfy app. */
export function subscribeUrl(cfg: AlertsConfig): string {
  const route = parseAlertServer(cfg.server);
  return route.kind === "https" ? `${route.origin}/${cfg.topic}` : `http://${route.host}/${cfg.topic}`;
}

/** One POST. Returns the HTTP status; a network failure throws (NetError over HTTPS, Error over SOCKS). */
async function postOnce(net: Net, route: AlertRoute, topic: string, msg: AlertMessage): Promise<number> {
  if (route.kind === "https") {
    const headers = { Title: msg.title, "User-Agent": ALERT_USER_AGENT };
    return net.httpsPost(`${route.origin}/${topic}`, msg.body, { headers, timeoutMs: HTTPS_TIMEOUT_MS });
  }
  const r = await httpRequest(net.dial, route.host, `/${topic}`, {
    method: "POST",
    body: msg.body,
    headers: { Title: msg.title },
    userAgent: ALERT_USER_AGENT,
    timeoutMs: SOCKS_TIMEOUT_MS,
    readBody: false,
  });
  return r.status;
}

/**
 * Sends `msg` to the configured ntfy server: directly over HTTPS, or through SOCKS for a .anyone
 * server. A network failure is retried once (ALERT_ATTEMPTS); every failure is an AlertError,
 * except an unexpected (non-network) error over HTTPS, which is rethrown as is.
 */
export async function sendAlert(net: Net, cfg: AlertsConfig, msg: AlertMessage): Promise<void> {
  if (!TOPIC_PATTERN.test(cfg.topic)) throw new AlertError('no alert topic is set; run "anyone-host alerts on"');
  const route = parseAlertServer(cfg.server);
  let status = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      status = await postOnce(net, route, cfg.topic, msg);
      break;
    } catch (e) {
      if (route.kind === "https" && !(e instanceof NetError)) throw e;
      if (attempt >= ALERT_ATTEMPTS) {
        throw new AlertError(`could not reach the ntfy server: ${sanitizeLogLine(e instanceof Error ? e.message : String(e))}`);
      }
    }
  }
  if (status < 200 || status > 299) throw new AlertError(`the ntfy server answered HTTP ${status}`);
}
