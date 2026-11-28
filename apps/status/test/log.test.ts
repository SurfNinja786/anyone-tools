import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { installCrashHandlers, MAX_LOG_CHARS, sanitizeLogLine } from "../src/log";

describe("sanitizeLogLine", () => {
  test("escapes ESC, CR, LF, NUL and DEL; keeps tab and printable text", () => {
    expect(sanitizeLogLine("a\x1b[31mb")).toBe("a\\x1b[31mb");
    expect(sanitizeLogLine("a\rb")).toBe("a\\x0db");
    expect(sanitizeLogLine("line1\nline2")).toBe("line1\\x0aline2");
    expect(sanitizeLogLine("a\x00b\x7f")).toBe("a\\x00b\\x7f");
    expect(sanitizeLogLine("tab\there ünïcode")).toBe("tab\there ünïcode");
  });

  test("escapes the C1 control range \\x80-\\x9f", () => {
    expect(sanitizeLogLine("a\x80b")).toBe("a\\x80b");
    expect(sanitizeLogLine("a\x9bb")).toBe("a\\x9bb"); // CSI
    expect(sanitizeLogLine("a\x9fb")).toBe("a\\x9fb");
    expect(sanitizeLogLine("\xa0\xe9")).toBe("\xa0\xe9"); // NBSP and é are kept
  });

  test("escapes U+2028 and U+2029 line/paragraph separators", () => {
    expect(sanitizeLogLine("a\u2028b")).toBe("a\\u2028b");
    expect(sanitizeLogLine("a\u2029b")).toBe("a\\u2029b");
  });

  test("caps each message at 2000 chars", () => {
    expect(MAX_LOG_CHARS).toBe(2000);
    expect(sanitizeLogLine("x".repeat(5000)).length).toBe(2000);
    expect(sanitizeLogLine("\n".repeat(1000)).length).toBe(2000);
    expect(sanitizeLogLine("short")).toBe("short");
  });
});

describe("installCrashHandlers", () => {
  for (const event of ["unhandledRejection", "uncaughtException"] as const) {
    test(`${event} logs at error level and exits 1`, () => {
      const proc = new EventEmitter();
      const logs: string[] = [];
      const exits: number[] = [];
      installCrashHandlers(proc, (level, msg) => logs.push(`${level}: ${msg}`), (code) => exits.push(code));
      proc.emit(event, new Error("boom"));
      expect(exits).toEqual([1]);
      expect(logs.length).toBe(1);
      expect(logs[0]).toStartWith(`error: ${event}: `);
      expect(logs[0]).toContain("boom");
    });
  }

  test("a non-Error reason is still logged", () => {
    const proc = new EventEmitter();
    const logs: string[] = [];
    installCrashHandlers(proc, (level, msg) => logs.push(`${level}: ${msg}`), () => {});
    proc.emit("unhandledRejection", "plain string");
    expect(logs).toEqual(["error: unhandledRejection: plain string"]);
  });
});
