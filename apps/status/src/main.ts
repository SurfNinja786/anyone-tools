import { socksDial } from "@anyone-tools/hosts-list";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { loadConfig, longRoundWarning, msUntilNextMark, type StatusConfig } from "./config";
import { StatusDb } from "./db";
import { formatLogLine, installCrashHandlers } from "@anyone-tools/common";
import { sweepTempFiles, writeAtomic } from "./render";
import { runRound, type LogLevel } from "./round";
import { buildDeps } from "./wire";

const journald = Boolean(process.env.JOURNAL_STREAM);
const log = (level: LogLevel, msg: string) =>
  (level === "error" ? console.error : console.log)(formatLogLine(level, msg, { journald }));

installCrashHandlers(process, log, (code) => process.exit(code));

let cfg: StatusConfig;
try {
  cfg = loadConfig();
} catch (e) {
  log("error", `anyone-status: invalid configuration: ${(e as Error).message}`);
  process.exit(2);
}

let db: StatusDb;
try {
  await mkdir(dirname(cfg.dbPath), { recursive: true });
  db = new StatusDb(cfg.dbPath);
} catch (e) {
  log("error", `anyone-status: cannot open database at ${cfg.dbPath}: ${String((e as Error).message ?? e)}`);
  process.exit(1);
}
const deps = buildDeps(cfg, {
  dial: socksDial({ host: cfg.socksHost, port: cfg.socksPort }),
  db,
  log,
  write: (name, content) => writeAtomic(cfg.outDir, name, content),
});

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
  const started = Date.now();
  try {
    await runRound(deps);
  } catch (e) {
    log("error", `round failed: ${(e as Error).stack ?? e}`);
  }
  const slow = longRoundWarning(Date.now() - started, cfg.intervalMs);
  if (slow) log("warn", slow);
  if (once) break;
  await Bun.sleep(msUntilNextMark(Date.now(), cfg.intervalMs));
}
db.close();
