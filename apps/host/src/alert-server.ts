// The one definition of an alert server, shared by the sender (alerts.ts) and the state file's
// validation (state.ts), so state accepts exactly what can be sent to. No imports from either.
import { sanitizeLogLine } from "@anyone-tools/common";
import { isValidAddress } from "@anyone-tools/hosts-list";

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

