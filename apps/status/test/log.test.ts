import { describe, expect, test } from "bun:test";
import { MAX_LOG_CHARS, sanitizeLogLine } from "../src/log";

describe("sanitizeLogLine", () => {
  test("escapes ESC, CR, LF, NUL and DEL; keeps tab and printable text", () => {
    expect(sanitizeLogLine("a\x1b[31mb")).toBe("a\\x1b[31mb");
    expect(sanitizeLogLine("a\rb")).toBe("a\\x0db");
    expect(sanitizeLogLine("line1\nline2")).toBe("line1\\x0aline2");
    expect(sanitizeLogLine("a\x00b\x7f")).toBe("a\\x00b\\x7f");
    expect(sanitizeLogLine("tab\there ünïcode")).toBe("tab\there ünïcode");
  });

  test("caps each message at 2000 chars", () => {
    expect(MAX_LOG_CHARS).toBe(2000);
    expect(sanitizeLogLine("x".repeat(5000)).length).toBe(2000);
    expect(sanitizeLogLine("\n".repeat(1000)).length).toBe(2000);
    expect(sanitizeLogLine("short")).toBe("short");
  });
});
