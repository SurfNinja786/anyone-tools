import { installCrashHandlers } from "@anyone-tools/common";
import { socksDial } from "@anyone-tools/hosts-list";
import { runCli } from "./cli";
import { COMMANDS } from "./commands";
import { crashOnce, flushThenExit, installBrokenPipeExit, makeLogger, parseSudoUid, terminalIO, type Ctx } from "./context";
import { realNet } from "./net";
import { realSys } from "./sys-real";
import { SOCKS_HOST, SOCKS_PORT, hostAnyoneNet } from "./wire";

// Nothing here touches the disk, the network or a lock: constructing these is free, and
// `--version` is answered by runCli before any command (or Ctx member) is used.
// Under systemd (the watchdog), JOURNAL_STREAM is set and lines carry journald priority markers.
const log = makeLogger((line) => void process.stderr.write(`${line}\n`), process.env);
const exitFlushed = (code: number) => flushThenExit([process.stdout, process.stderr], (c) => process.exit(c), code);
installBrokenPipeExit(process, (code) => process.exit(code));
const crash = crashOnce(log, (code) => void exitFlushed(code));
installCrashHandlers(process, crash.log, crash.exit);

const sys = realSys;
const net = realNet({ dial: socksDial({ host: SOCKS_HOST, port: SOCKS_PORT }) });
const io = terminalIO();
const ctx: Ctx = {
  sys,
  net,
  anyone: hostAnyoneNet(sys, net, log),
  io,
  log,
  uid: process.getuid?.() ?? -1,
  sudoUid: parseSudoUid(process.env.SUDO_UID),
  arch: process.arch,
  cwd: process.cwd(),
  sleep: (ms) => Bun.sleep(ms),
  monotonicNow: () => performance.now(),
  random: (n) => crypto.getRandomValues(new Uint8Array(n)),
};

let code = 1;
try {
  code = await runCli(process.argv.slice(2), ctx, COMMANDS);
} finally {
  io.close();
}
await exitFlushed(code);
