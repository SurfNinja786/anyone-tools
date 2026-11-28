import { alertWarning, newTopic, parseAlertServer, sendAlert, subscribeUrl, TEST_ALERT, type AlertRoute } from "../alerts";
import { confirm, UsageError, type Command } from "../cli";
import { requireRoot, type Ctx } from "../context";
import { loadState, TOPIC_PATTERN, updateState } from "../state";

const SOCKS_NOTE = "Alerts will travel through the Anyone network to that .anyone server, so it will not learn this server's IP address.";
const TEXT_NOTE =
  'Every alert reads only "Server alert: Your server needs attention. Log in and check its status." It never names your site. ' +
  "When one arrives, log in and run: sudo anyone-host status. " +
  "One is sent only when the site stays down after a restart, at most once every 6 hours.";

/** Shows the privacy warning, asks, and turns alerts on. Returns false when the owner says no. */
/** The form saved in state: https://host[:port] (the origin), or http://<address>.anyone. */
function normalServer(route: AlertRoute): string {
  return route.kind === "https" ? route.origin : `http://${route.host}`;
}

/** The saved form of a server already in state, or null when it no longer parses. */
function savedServer(raw: string): string | null {
  try {
    return normalServer(parseAlertServer(raw));
  } catch {
    return null;
  }
}

export async function enableAlerts(ctx: Ctx, rawServer: string, yes: boolean): Promise<boolean> {
  const route = parseAlertServer(rawServer); // validates --server before anything is shown or saved
  const server = normalServer(route);
  ctx.io.out(alertWarning(route) ?? SOCKS_NOTE);
  ctx.io.out(TEXT_NOTE);
  if (!(await confirm(ctx.io, "Turn alerts on?", { yes }))) {
    ctx.io.out("Alerts stay off.");
    return false;
  }
  // STATE_LOCK only around this save; the topic is kept when the server did not change.
  const { alerts } = await updateState(ctx.sys, (fresh) => {
    const keepTopic = savedServer(fresh.alerts.server) === server && TOPIC_PATTERN.test(fresh.alerts.topic);
    return { ...fresh, alerts: { enabled: true, server, topic: keepTopic ? fresh.alerts.topic : newTopic(ctx.random) } };
  });
  ctx.io.out(`Alerts are on. In the ntfy app, subscribe to: ${subscribeUrl(alerts)}`);
  if (route.kind === "socks") ctx.io.out("Your phone can reach a .anyone server only while it is connected to the Anyone network.");
  ctx.io.out('Keep that address private: anyone who has it can read your alerts. Send a test with "sudo anyone-host alerts test".');
  return true;
}

export const alertsCommand: Command = async (ctx, args) => {
  requireRoot(ctx);
  const sub = args.args[0];
  if (args.args.length !== 1 || (sub !== "on" && sub !== "off" && sub !== "test")) {
    throw new UsageError("usage: anyone-host alerts on|off|test [--server URL]");
  }
  if (args.server !== null && sub !== "on") throw new UsageError("--server only goes with: alerts on");
  if (sub === "on") {
    const server = args.server ?? (await loadState(ctx.sys)).alerts.server;
    return (await enableAlerts(ctx, server, args.yes)) ? 0 : 1;
  }
  if (sub === "off") {
    await updateState(ctx.sys, (fresh) => ({ ...fresh, alerts: { ...fresh.alerts, enabled: false } }));
    ctx.io.out("Alerts are off.");
    return 0;
  }
  const { alerts } = await loadState(ctx.sys);
  if (!alerts.enabled) {
    ctx.io.err("Alerts are off. Turn them on first: sudo anyone-host alerts on");
    return 1;
  }
  const warning = alertWarning(parseAlertServer(alerts.server));
  if (warning) ctx.io.out(warning);
  await sendAlert(ctx.net, alerts, TEST_ALERT);
  ctx.io.out(`Test alert sent. It should appear in the ntfy app for ${subscribeUrl(alerts)}, titled "Server alert".`);
  return 0;
};
