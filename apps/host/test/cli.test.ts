import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { confirm, confirmTyped, describeError, parseArgs, runCli, USAGE, UsageError, type Command } from "../src/cli";
import { cleanLines, makeLogger, RootError, requireRoot, terminalIO } from "../src/context";
import { NetError } from "../src/net";
import { STATE_LOCK } from "../src/paths";
import { Rollback } from "../src/rollback";
import { SourceChangedError } from "../src/site/walk";
import { ExecError, sysError } from "../src/sys";
import { VERSION } from "../src/version";
import { makeCtx } from "./helpers/ctx";

describe("parseArgs", () => {
  test("command, positionals and flags in any order", () => {
    expect(parseArgs(["publish", "--force", "./site"])).toEqual({
      command: "publish",
      args: ["./site"],
      force: true,
      yes: false,
      acceptTerms: false,
      server: null,
      template: null,
      help: false,
      version: false,
    });
  });
  test("value flags, with a space or an =", () => {
    expect(parseArgs(["alerts", "on", "--server", "https://n.example"]).server).toBe("https://n.example");
    expect(parseArgs(["setup", "--template=blog", "-y", "--accept-anyone-terms"])).toMatchObject({ template: "blog", yes: true, acceptTerms: true });
  });
  test("-- ends option parsing", () => {
    expect(parseArgs(["publish", "--", "--weird-folder"]).args).toEqual(["--weird-folder"]);
  });
  test("a value flag never takes a following option as its value; --x=value still may start with -", () => {
    expect(() => parseArgs(["alerts", "on", "--server", "--yes"])).toThrow(/--server needs a value/);
    expect(() => parseArgs(["setup", "--template", "-y"])).toThrow(/--template needs a value/);
    expect(parseArgs(["setup", "--template=-odd"]).template).toBe("-odd");
  });
  test("errors: unknown flag, missing value, value on a boolean flag", () => {
    expect(() => parseArgs(["setup", "--frobnicate"])).toThrow(UsageError);
    expect(() => parseArgs(["alerts", "on", "--server"])).toThrow(/needs a value/);
    expect(() => parseArgs(["publish", "--force=yes"])).toThrow(/does not take a value/);
  });
});

describe("confirm and confirmTyped", () => {
  test("--yes answers without prompting, and says so", async () => {
    const t = makeCtx({ interactive: true });
    expect(await confirm(t.ctx.io, "Go?", { yes: true })).toBe(true);
    expect(t.asked).toEqual([]);
    expect(t.out).toEqual(["Go? yes (--yes)"]);
  });
  test("y and yes are yes; anything else, or end of input, is no", async () => {
    const t = makeCtx({ interactive: true, answers: ["y", "YES", "n", ""] });
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await confirm(t.ctx.io, "Go?", { yes: false }));
    expect(results).toEqual([true, true, false, false, false]);
    expect(t.asked[0]).toBe("Go? [y/N] ");
  });
  test("non-interactive without --yes is a UsageError with the hint", async () => {
    const t = makeCtx({ interactive: false });
    await expect(confirm(t.ctx.io, "Accept?", { yes: false, hint: "pass --accept-anyone-terms" })).rejects.toThrow(/--accept-anyone-terms/);
  });
  test("confirmTyped needs the exact words, and is always no without a terminal", async () => {
    const t = makeCtx({ interactive: true, answers: ["delete my keys", "delete my key"] });
    expect(await confirmTyped(t.ctx.io, "Type: ", "delete my keys")).toBe(true);
    expect(await confirmTyped(t.ctx.io, "Type: ", "delete my keys")).toBe(false);
    expect(await confirmTyped(makeCtx({ interactive: false }).ctx.io, "Type: ", "x")).toBe(false);
  });
});

describe("runCli", () => {
  const ok: Command = async (ctx, args) => (ctx.io.out(`ran with ${args.args.join(",")}`), 0);
  const boom: Command = async () => {
    throw new Error("disk full\x1b[2J");
  };
  const usage: Command = async () => {
    throw new UsageError("bad usage");
  };
  const busy: Command = async () => {
    throw sysError("EBUSY", STATE_LOCK);
  };
  const cmds = { ok, boom, usage, busy };

  test("--version and --help", async () => {
    const t = makeCtx();
    expect(await runCli(["--version"], t.ctx, cmds)).toBe(0);
    expect(t.out).toEqual([`anyone-host ${VERSION}`]);
    expect(await runCli(["--help"], t.ctx, cmds)).toBe(0);
    expect(t.out[1]).toBe(USAGE);
  });
  test("no command prints usage and exits 2", async () => {
    expect(await runCli([], makeCtx().ctx, cmds)).toBe(2);
  });
  test("routes to the command and returns its exit code", async () => {
    const t = makeCtx();
    expect(await runCli(["ok", "a", "b"], t.ctx, cmds)).toBe(0);
    expect(t.out).toEqual(["ran with a,b"]);
  });
  test("unknown command, and names inherited from Object, exit 2", async () => {
    const t = makeCtx();
    expect(await runCli(["nope"], t.ctx, cmds)).toBe(2);
    expect(await runCli(["toString"], t.ctx, cmds)).toBe(2);
    expect(t.err[0]).toContain('unknown command "nope"');
  });
  test("a UsageError exits 2, any other error exits 1 with the message", async () => {
    const t = makeCtx();
    expect(await runCli(["usage"], t.ctx, cmds)).toBe(2);
    expect(await runCli(["boom"], t.ctx, cmds)).toBe(1);
    expect(t.err).toEqual(["error: bad usage", "error: disk full\x1b[2J"]); // the real IO sanitises (cleanLines)
  });
  test("a held lock is an owner message, exit 1", async () => {
    const t = makeCtx();
    expect(await runCli(["busy"], t.ctx, cmds)).toBe(1);
    expect(t.err).toEqual(["error: another anyone-host command is running; try again in a moment"]);
  });
  test("a bad flag exits 2 before any command runs", async () => {
    const t = makeCtx();
    expect(await runCli(["ok", "--nope"], t.ctx, cmds)).toBe(2);
    expect(t.out).toEqual([]);
  });
  test("USAGE lists every command", () => {
    for (const c of ["setup", "status", "publish", "name", "backup-keys", "alerts", "update", "uninstall"]) expect(USAGE).toContain(`  ${c}`);
  });
});

describe("describeError", () => {
  test("a timed-out command says it may still be running", () => {
    const e = new ExecError("apt-get install -y anon", 124, "", true, 1_200_000);
    expect(describeError(e)).toBe(
      "apt-get install -y anon timed out after 1200000 ms: no error output. It may still be running; wait a few minutes before trying again.",
    );
    expect(describeError(new ExecError("nginx -t", 1, "bad"))).toBe("nginx -t failed (exit 1): bad");
  });
  test("a network failure", () => {
    expect(describeError(new NetError("timed out after 30000 ms: ntfy.sh"))).toBe(
      "network problem: timed out after 30000 ms: ntfy.sh. Check this server's internet connection and try again.",
    );
  });
  test("file system codes from Sys", () => {
    expect(describeError(sysError("ELOOP", "/root/keys.tar"))).toBe("refusing to use /root/keys.tar: it is a symbolic link");
    expect(describeError(sysError("EXDEV", "/srv/x/a.html"))).toBe(
      "/srv/x/a.html changed while anyone-host was using it (a folder was replaced by a link); nothing was changed, try again",
    );
    expect(describeError(sysError("EFBIG", "/srv/x/big.bin"))).toBe("/srv/x/big.bin is too large");
  });
  test("anyone-host's own errors keep their message", () => {
    const changed = new SourceChangedError("img/a.png", "EXDEV");
    expect(describeError(changed)).toBe(changed.message);
    expect(describeError("plain")).toBe("plain");
  });
});

describe("context helpers", () => {
  test("cleanLines escapes controls but keeps line breaks", () => {
    expect(cleanLines("a\x1b[31m\nb\rc")).toBe("a\\x1b[31m\nb\\x0dc");
  });
  test("requireRoot", () => {
    expect(() => requireRoot(makeCtx({ uid: 1000 }).ctx)).toThrow(RootError);
    expect(() => requireRoot(makeCtx({ uid: 0 }).ctx)).not.toThrow();
  });
  test("makeLogger: journald priority markers only under systemd (JOURNAL_STREAM)", () => {
    const lines: string[] = [];
    const at = () => new Date(Date.UTC(2026, 10, 28, 12));
    makeLogger((l) => lines.push(l), { JOURNAL_STREAM: "8:1234" }, at)("warn", "site down\nx");
    makeLogger((l) => lines.push(l), {}, at)("info", "site up");
    expect(lines).toEqual(["<4>2026-11-28T12:00:00.000Z WARN site down\\x0ax", "2026-11-28T12:00:00.000Z INFO site up"]);
  });
});

describe("terminalIO (injected streams)", () => {
  function streams() {
    const input = new PassThrough();
    const output = new PassThrough();
    const errOut = new PassThrough();
    const text = (s: PassThrough) => {
      const chunks: Buffer[] = [];
      s.on("data", (c: Buffer) => chunks.push(c));
      return () => Buffer.concat(chunks).toString("utf8");
    };
    return { input, output, errOut, outText: text(output), errText: text(errOut) };
  }

  test("prompt reads one line, output is sanitised", async () => {
    const s = streams();
    const io = terminalIO({ input: s.input, output: s.output, errOutput: s.errOut, interactive: true });
    expect(io.interactive).toBe(true);
    const answer = io.prompt("Name\x1b[2J? ");
    s.input.write("mysite\n");
    expect(await answer).toBe("mysite");
    io.out("hi\x07");
    io.err("bad\x1b");
    io.close();
    expect(s.outText()).toBe("Name\\x1b[2J? hi\\x07\n");
    expect(s.errText()).toBe("bad\\x1b\n");
  });

  test("end of input answers null, and so does every prompt after it", async () => {
    const s = streams();
    const io = terminalIO({ input: s.input, output: s.output, errOutput: s.errOut, interactive: true });
    const answer = io.prompt("Go? ");
    s.input.end();
    expect(await answer).toBeNull();
    expect(await io.prompt("Again? ")).toBeNull();
    io.close();
    expect(await io.prompt("After close? ")).toBeNull();
  });
});

describe("Rollback", () => {
  test("undoes newest first, reports a failing undo and keeps going", async () => {
    const order: string[] = [];
    const rb = new Rollback();
    rb.add("a", async () => void order.push("a"));
    rb.add("b", async () => {
      throw new Error("stuck");
    });
    rb.add("c", async () => void order.push("c"));
    const reports: string[] = [];
    expect(await rb.run((m) => reports.push(m))).toEqual(["c", "a"]);
    expect(order).toEqual(["c", "a"]);
    expect(reports).toEqual(["could not undo b: stuck"]);
    expect(await rb.run(() => {})).toEqual([]); // cleared
  });
  test("an undo that returns false did nothing and is not listed", async () => {
    const rb = new Rollback();
    rb.add("anon config", async () => false);
    rb.add("nginx site", async () => {});
    expect(await rb.run(() => {})).toEqual(["nginx site"]);
  });
  test("reports an undo error the way runCli would (describeError)", async () => {
    const rb = new Rollback();
    rb.add("restart anon", async () => {
      throw new ExecError("systemctl restart anon@default", 124, "", true, 120_000);
    });
    const reports: string[] = [];
    await rb.run((m) => reports.push(m));
    expect(reports).toEqual([
      "could not undo restart anon: systemctl restart anon@default timed out after 120000 ms: no error output. It may still be running; wait a few minutes before trying again.",
    ]);
  });
});
