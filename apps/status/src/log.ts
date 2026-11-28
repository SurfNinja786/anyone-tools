import type { LogLevel } from "./round";

export const MAX_LOG_CHARS = 2000;

/**
 * Makes one log message safe for a terminal or the journal: C0 and C1 control characters
 * (including newline, excluding tab) and DEL become \xNN escapes, U+2028/U+2029 become \uNNNN
 * escapes, and the result is capped at MAX_LOG_CHARS.
 */
export function sanitizeLogLine(msg: string): string {
  return msg
    .replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`)
    .slice(0, MAX_LOG_CHARS);
}

interface ProcessLike {
  on(event: "unhandledRejection" | "uncaughtException", listener: (reason: unknown) => void): unknown;
}

/** Logs a crash at error level, then exits 1 so systemd restarts the service with the cause in the journal. */
export function installCrashHandlers(
  proc: ProcessLike,
  log: (level: LogLevel, msg: string) => void,
  exit: (code: number) => void,
): void {
  for (const event of ["unhandledRejection", "uncaughtException"] as const) {
    proc.on(event, (reason) => {
      log("error", `${event}: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
      exit(1);
    });
  }
}
