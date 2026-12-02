import { formatLogLine, sanitizeLogLine, type LogLevel } from "@anyone-tools/common";
import { createInterface, type Interface } from "node:readline";
import type { Net } from "./net";
import type { Sys } from "./sys";
import type { AnyoneNet } from "./wire";

/** Terminal I/O. Every line written is sanitised, so untrusted text cannot drive the terminal. */
export interface CliIO {
  out(text: string): void;
  err(text: string): void;
  /** One line from the terminal, or null at end of input. Only called when `interactive`. */
  prompt(question: string): Promise<string | null>;
  /** stdin and stdout are a terminal. When false, nothing may prompt. */
  interactive: boolean;
}

/** Everything a command needs. main.ts builds the real one; tests use makeCtx(). */
export interface Ctx {
  sys: Sys;
  net: Net;
  anyone: AnyoneNet;
  io: CliIO;
  log: (level: LogLevel, msg: string) => void;
  uid: number;
  /** SUDO_UID when run through sudo (trusted, with root, to own a site folder), else null. */
  sudoUid: number | null;
  /** process.arch: "x64" or "arm64" on supported machines. */
  arch: string;
  cwd: string;
  sleep: (ms: number) => Promise<void>;
  /** A clock that never steps back (performance.now() in main.ts), for elapsed-time loops. */
  monotonicNow: () => number;
  /** Crypto-strength random bytes. */
  random: (n: number) => Uint8Array;
}

/** SUDO_UID as a uid (a non-negative integer below 2^32 - 1), or null when unset or malformed. */
export function parseSudoUid(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,10}$/.test(raw)) return null;
  const n = Number(raw);
  return n <= 0xfffffffe ? n : null; // 0xffffffff is (uid_t)-1, "no user"
}

/**
 * Waits until each stream has flushed what was written before (an empty write's callback runs
 * after them), then exits. process.exit alone can cut off piped output, a crash report included.
 */
export async function flushThenExit(
  streams: { write(chunk: string, cb: () => void): unknown }[],
  exit: (code: number) => void,
  code: number,
): Promise<void> {
  for (const s of streams) await new Promise<void>((r) => s.write("", () => r()));
  exit(code);
}

export class RootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RootError";
  }
}

export function requireRoot(ctx: Ctx): void {
  if (ctx.uid !== 0) throw new RootError("this command needs root. Run it with sudo, for example: sudo anyone-host status");
}

/** Escapes control characters on every line (keeps the line breaks themselves). */
export function cleanLines(text: string): string {
  return text.split("\n").map(sanitizeLogLine).join("\n");
}

/**
 * A log function writing formatLogLine lines. Under systemd (JOURNAL_STREAM is set) each line
 * starts with a journald priority marker, so `journalctl -p warning` works.
 */
export function makeLogger(
  write: (line: string) => void,
  env: Record<string, string | undefined>,
  now: () => Date = () => new Date(),
): (level: LogLevel, msg: string) => void {
  const journald = Boolean(env.JOURNAL_STREAM);
  return (level, msg) => write(formatLogLine(level, msg, { journald, at: now() }));
}

const MAX_ANSWER_CHARS = 1000;

/**
 * The real terminal. The streams are injectable for tests; by default stdin, stdout and stderr,
 * interactive when stdin and stdout are both TTYs. No signal handler is installed here: Ctrl-C
 * ends the process (withLock removes any held lock first).
 */
export function terminalIO(
  opts: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream; errOutput?: NodeJS.WritableStream; interactive?: boolean } = {},
): CliIO & { close(): void } {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const errOutput = opts.errOutput ?? process.stderr;
  let rl: Interface | null = null;
  let closed = false; // once the input ends (or close()), every prompt answers null
  const reader = () => {
    if (!rl) {
      rl = createInterface({ input, output, terminal: false });
      rl.once("close", () => {
        closed = true;
      });
    }
    return rl;
  };
  return {
    interactive: opts.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    out: (text) => void output.write(`${cleanLines(text)}\n`),
    err: (text) => void errOutput.write(`${cleanLines(text)}\n`),
    prompt: (question) =>
      new Promise((resolve) => {
        if (closed) return resolve(null);
        const r = reader();
        let settled = false;
        const onClose = () => {
          if (!settled) {
            settled = true;
            resolve(null);
          }
        };
        r.once("close", onClose);
        try {
          r.question(cleanLines(question), (answer) => {
            if (settled) return;
            settled = true;
            r.off("close", onClose);
            resolve(answer.slice(0, MAX_ANSWER_CHARS));
          });
        } catch {
          onClose(); // closed underneath us (ERR_USE_AFTER_CLOSE)
        }
      }),
    close: () => {
      closed = true;
      rl?.close();
    },
  };
}

/** True for the error a write gets when the reader has gone away (`anyone-host status | head -1`). */
export function isBrokenPipe(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "EPIPE";
}

/**
 * A reader that stops early (`anyone-host status | head -1`) closes our output. Over SSH, SIGPIPE
 * is ignored, so the next write throws EPIPE: stop quietly with the usual broken-pipe status
 * (128 + SIGPIPE) instead of a crash report. Install before installCrashHandlers.
 */
export function installBrokenPipeExit(
  proc: { on(event: "uncaughtException" | "unhandledRejection", listener: (e: unknown) => void): unknown },
  exit: (code: number) => void,
): void {
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    proc.on(event, (e) => {
      if (isBrokenPipe(e)) exit(141);
    });
  }
}

/**
 * For installCrashHandlers: the first crash is logged and exits (after the flush); a second one
 * that arrives while that flush runs is neither logged nor exits again.
 */
export function crashOnce(
  log: (level: LogLevel, msg: string) => void,
  exit: (code: number) => void,
): { log: (level: LogLevel, msg: string) => void; exit: (code: number) => void } {
  let exiting = false;
  return {
    log: (level, msg) => {
      if (!exiting) log(level, msg);
    },
    exit: (code) => {
      if (exiting) return;
      exiting = true;
      exit(code);
    },
  };
}
