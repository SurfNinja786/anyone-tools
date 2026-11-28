import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "../src");

describe("lock discipline", () => {
  test("only locks.ts calls sys.withLock; everything else uses withHostLock", () => {
    const offenders: string[] = [];
    for (const file of new Bun.Glob("**/*.ts").scanSync(SRC)) {
      if (file === "locks.ts") continue;
      const lines = readFileSync(join(SRC, file), "utf8").split("\n");
      lines.forEach((l, i) => {
        if (/\bsys\.withLock\(/.test(l)) offenders.push(`${relative(SRC, join(SRC, file))}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  test("the check finds a call when there is one", () => {
    expect(/\bsys\.withLock\(/.test("  return sys.withLock(STATE_LOCK, async () => {")).toBe(true);
    expect(/\bsys\.withLock\(/.test(readFileSync(join(SRC, "locks.ts"), "utf8"))).toBe(true);
  });
});
