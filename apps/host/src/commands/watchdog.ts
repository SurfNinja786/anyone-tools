import { DOWN_ALERT, sendAlert } from "../alerts";
import { describeError, type Command } from "../cli";
import { requireRoot, type Ctx } from "../context";
import { loadState, updateStateIfExists, type HostState } from "../state";
import { PATHS } from "../paths";
import { type Sys } from "../sys";
import { VERIFY_ARGS } from "../system/anonrc";
import { ANON_UNIT, restartUnit } from "../system/systemd";
import { runWatchdog, withWatchdogLock, type WatchdogRun } from "../watchdog";

/**
 * Run by anyone-host-watchdog.service every 10 minutes; logs go to the journal. One run at a time
 * (WATCHDOG_LOCK, not waited for: another run in progress means exit 0). STATE_LOCK is taken only
 * for the final save, never across a probe, the network check, a restart or the 2-minute wait.
 */
export const watchdogCommand: Command = async (ctx) => {
  requireRoot(ctx);
  return (await withWatchdogLock(ctx.sys, ctx.log, () => runOnce(ctx))) ?? 0;
};

/**
 * The watchdog's check before a restart (final review I1): `anon … --verify-config` for
 * anon@default, `nginx -t` for nginx, the same checks setup and uninstall run. Null when the
 * config is valid, else a one-line reason.
 */
export async function configProblem(sys: Sys, unit: string, timeoutMs: number): Promise<string | null> {
  const check =
    unit === ANON_UNIT ? { cmd: PATHS.anonBin, args: VERIFY_ARGS } : unit === "nginx" ? { cmd: "nginx", args: ["-t"] } : null;
  if (!check) return `no config check is known for ${unit}`;
  const r = await sys.exec(check.cmd, check.args, { timeoutMs });
  if (r.timedOut) return `${check.cmd} ${check.args.at(-1)} timed out after ${timeoutMs} ms`;
  if (r.code === 0) return null;
  const why = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ").slice(0, 300);
  return `${check.cmd} ${check.args.at(-1)} failed with exit ${r.code}${why ? `: ${why}` : ""}`;
}

async function runOnce(ctx: Ctx): Promise<number> {
  let state: HostState;
  try {
    state = await loadState(ctx.sys); // a plain read; the save below re-reads under the lock
  } catch (e) {
    ctx.log("error", `cannot read the state file: ${describeError(e)}`);
    return 1;
  }
  const address = state.address;
  if (!address) {
    ctx.log("error", 'anyone-host is not set up (the state file has no site address); nothing to check. Run "anyone-host setup".');
    return 1;
  }
  let run: WatchdogRun;
  try {
    run = await runWatchdog(
      {
        probe: () => ctx.anyone.probe(address),
        refresh: () => ctx.anyone.refreshDescriptor(address),
        networkCheck: () => ctx.anyone.networkCheck(),
        restart: (u, ms) => restartUnit(ctx.sys, u, ms),
        checkConfig: (u, ms) => configProblem(ctx.sys, u, ms),
        sleep: ctx.sleep,
        now: () => ctx.sys.now(),
        log: ctx.log,
        // M2: "alerts off" during the run is respected. A missing file loads as defaults (alerts off).
        alertsNow: () => loadState(ctx.sys),
        alert: (alerts) => sendAlert(ctx.net, alerts, DOWN_ALERT),
      },
      state,
    );
  } catch (e) {
    ctx.log("error", `watchdog run failed: ${describeError(e)}`);
    return 1;
  }
  let saved: HostState | null;
  try {
    saved = await updateStateIfExists(ctx.sys, (fresh) => ({
      ...fresh,
      lastCheck: run.result,
      lastAlertAt: run.lastAlertAt,
      networkStreak: run.networkStreak,
      lastRestartAt: run.lastRestartAt,
      restartBackoffMs: run.restartBackoffMs,
    }));
  } catch (e) {
    ctx.log("error", `could not save the result: ${describeError(e)}; the next run tries again`);
    return 1;
  }
  if (saved === null) ctx.log("info", "anyone-host was uninstalled during this run; nothing saved");
  return 0;
}
