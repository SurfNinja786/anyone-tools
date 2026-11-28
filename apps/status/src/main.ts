import { fetchVerifiedHostsList, httpGet, socksDial, tcpReachable } from "@anyone-tools/hosts-list";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { loadConfig, msUntilNextMark, type StatusConfig } from "./config";
import { StatusDb } from "./db";
import { installCrashHandlers, sanitizeLogLine } from "./log";
import { sweepTempFiles, writeAtomic } from "./render";
import { runRound, type LogLevel } from "./round";

const log = (level: LogLevel, msg: string) =>
  (level === "error" ? console.error : console.log)(`${new Date().toISOString()} ${level.toUpperCase()} ${sanitizeLogLine(msg)}`);

installCrashHandlers(process, log, (code) => process.exit(code));

let cfg: StatusConfig;
try {
  cfg = loadConfig();
} catch (e) {
  console.error(`anyone-status: invalid configuration: ${sanitizeLogLine((e as Error).message)}`);
  process.exit(2);
}

let db: StatusDb;
try {
  await mkdir(dirname(cfg.dbPath), { recursive: true });
  db = new StatusDb(cfg.dbPath);
} catch (e) {
  console.error(`anyone-status: cannot open database at ${sanitizeLogLine(cfg.dbPath)}: ${sanitizeLogLine(String((e as Error).message ?? e))}`);
  process.exit(1);
}
const dial = socksDial({ host: cfg.socksHost, port: cfg.socksPort });

const deps = {
  db,
  socksReachable: () => tcpReachable(cfg.socksHost, cfg.socksPort, 3_000),
  fetchList: () =>
    fetchVerifiedHostsList({
      get: (host, path) => httpGet(dial, host, path, { timeoutMs: cfg.listTimeoutMs, readBody: true, maxBodyBytes: 2_000_000 }),
      now: () => new Date(),
    }),
  probe: async (address: string) => {
    const r = await httpGet(dial, address, "/", { timeoutMs: cfg.siteTimeoutMs, readBody: false });
    return { status: r.status, ms: r.ms };
  },
  now: () => Date.now(),
  concurrency: cfg.concurrency,
  log,
  write: (name: string, content: string) => writeAtomic(cfg.outDir, name, content),
};

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    log("info", `${sig} received; shutting down`);
    db.close();
    process.exit(0);
  });
}

log("info", `anyone-status starting: socks ${cfg.socksHost}:${cfg.socksPort}, out ${cfg.outDir}`);
const swept = await sweepTempFiles(cfg.outDir);
if (swept) log("info", `removed ${swept} leftover temp file(s) from ${cfg.outDir}`);
const once = process.argv.includes("--once");
while (true) {
  try {
    await runRound(deps);
  } catch (e) {
    log("error", `round failed: ${(e as Error).stack ?? e}`);
  }
  if (once) break;
  await Bun.sleep(msUntilNextMark(Date.now(), cfg.intervalMs));
}
db.close();
