import { describe, expect, test } from "bun:test";
import { WATCHDOG_WAIT_NOTE } from "../src/watchdog";
import { LIVE_SIGNERS } from "@anyone-tools/hosts-list";
import { parseArgs } from "../src/cli";
import { ANONRC_KEPT_BACKUP, BACKUP_NOT_ABSOLUTE, BACKUP_QUESTION, uninstallCommand } from "../src/commands/uninstall";
import { PATHS, PUBLISH_LOCK, RUN_DIR, STATE_LOCK, WATCHDOG_LOCK } from "../src/paths";
import { defaultState, saveState } from "../src/state";
import { mergeAnonrc, VERIFY_ARGS } from "../src/system/anonrc";
import { nginxSiteConfig } from "../src/system/nginx";
import { watchdogServiceUnit, watchdogTimerUnit } from "../src/system/systemd";
import { TIMEOUTS } from "../src/system/timeouts";
import { makeCtx } from "./helpers/ctx";
import { FakeSys } from "./helpers/fake-sys";

const ADDRESS = LIVE_SIGNERS[0];
const USER_ANONRC = "Log notice syslog\n";

/** The machine as setup leaves it. */
async function installed(opts: { anonRejects?: boolean } = {}): Promise<FakeSys> {
  const sys = new FakeSys()
    .seedFile(PATHS.anonBin, "ELF", 0o755)
    .seedFile(PATHS.anonrc, mergeAnonrc(USER_ANONRC, 8091))
    .seedFile(PATHS.nginxSiteAvailable, nginxSiteConfig(8091))
    .seedLink(PATHS.nginxSiteEnabled, PATHS.nginxSiteAvailable)
    .seedFile(PATHS.nginxDefaultAvailable, "server {}\n")
    .seedFile(PATHS.watchdogService, watchdogServiceUnit())
    .seedFile(PATHS.watchdogTimer, watchdogTimerUnit())
    .seedFile(`${PATHS.releasesDir}/20261128T101500Z/index.html`, "x")
    .seedLink(PATHS.currentLink, "releases/20261128T101500Z")
    .seedFile(`${PATHS.hsDir}/hs_ed25519_secret_key`, "secret", 0o600)
    .seedFile(PATHS.hsHostname, `${ADDRESS}\n`, 0o600)
    .seedFile(`${PATHS.siteSource}/index.html`, "mine")
    .seedDir("/root");
  if (opts.anonRejects) {
    sys.onExec((cmd, args) => (cmd === PATHS.anonBin && args.includes("--verify-config") ? { code: 1, stdout: "", stderr: "[warn] Failed to parse/validate config" } : undefined));
  }
  await saveState(sys, { ...defaultState(), port: 8091, address: ADDRESS, disabledDefaultSite: true });
  await sys.writeFile(PATHS.anonrcBackup, USER_ANONRC, 0o600);
  sys.calls.length = 0;
  return sys;
}

async function expectEverythingButKeysGone(sys: FakeSys) {
  expect(sys.text(PATHS.anonrc)).toBe(USER_ANONRC);
  expect(await sys.exists(PATHS.nginxSiteAvailable)).toBe(false);
  expect(await sys.exists(PATHS.nginxSiteEnabled)).toBe(false);
  expect(await sys.readlink(PATHS.nginxDefaultEnabled)).toBe(PATHS.nginxDefaultAvailable);
  expect(await sys.exists(PATHS.watchdogTimer)).toBe(false);
  expect(await sys.exists(PATHS.watchdogService)).toBe(false);
  expect(await sys.exists(PATHS.webRoot)).toBe(false);
  expect(await sys.exists(PATHS.stateDir)).toBe(false);
  expect(sys.text(`${PATHS.siteSource}/index.html`)).toBe("mine"); // the owner's source is never touched
}

describe("uninstall", () => {
  test("asks everything first, removes everything, deletes the keys only after both confirmations", async () => {
    const sys = await installed();
    let callsWhenAsked: number[] = [];
    const t = makeCtx({ sys, interactive: true, answers: ["y", "", "y", "delete my keys"] });
    const prompt = t.ctx.io.prompt;
    t.ctx.io.prompt = (q) => ((callsWhenAsked = [...callsWhenAsked, sys.calls.length]), prompt(q));
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall"]))).toBe(0);
    await expectEverythingButKeysGone(sys);
    expect(await sys.exists(PATHS.hsDir)).toBe(false);
    expect(t.asked.length).toBe(4);
    expect(t.asked[3]).toContain('Type "delete my keys"');
    expect(callsWhenAsked).toEqual([0, 0, 0, 0]); // every question before the first change
    expect(sys.commands()).toContain("systemctl restart anon@default");
    expect(sys.commands().filter((c) => c.startsWith("apt-get"))).toEqual([]); // packages stay
    expect(t.out.join("\n")).toContain("anon and nginx stay installed");
  });

  test("removal order: watchdog, anonrc, nginx, web root, keys, state", async () => {
    const sys = await installed();
    const order: string[] = [];
    const rm = sys.rm.bind(sys);
    sys.rm = async (p, o) => {
      for (const [name, path] of [
        ["watchdog", PATHS.watchdogTimer],
        ["nginx", PATHS.nginxSiteAvailable],
        ["webroot", PATHS.webRoot],
        ["keys", PATHS.hsDir],
        ["state", PATHS.stateDir],
      ] as const) {
        if (p === path) order.push(name);
      }
      return rm(p, o);
    };
    sys.onExec((cmd, args) => {
      if (cmd === PATHS.anonBin && args.includes("--verify-config")) order.push("anonrc");
      return undefined;
    });
    const t = makeCtx({ sys, interactive: true, answers: ["y", "", "y", "delete my keys"] });
    await uninstallCommand(t.ctx, parseArgs(["uninstall"]));
    expect(order).toEqual(["watchdog", "anonrc", "nginx", "webroot", "keys", "state"]);
  });

  test("locks: WATCHDOG_LOCK after the watchdog is removed; PUBLISH_LOCK for the web root; STATE_LOCK only for the state folder", async () => {
    const sys = await installed();
    const seen: Record<string, { watchdog: boolean; publish: boolean; state: boolean }> = {};
    const held = () => ({ watchdog: sys.nodes.has(WATCHDOG_LOCK), publish: sys.nodes.has(PUBLISH_LOCK), state: sys.nodes.has(STATE_LOCK) });
    const rm = sys.rm.bind(sys);
    sys.rm = async (p, o) => {
      if (p === PATHS.watchdogTimer) seen.watchdog = held();
      if (p === PATHS.webRoot) seen.webroot = held();
      if (p === PATHS.stateDir) seen.state = held();
      return rm(p, o);
    };
    sys.onExec((cmd, args) => {
      if (cmd === "systemctl" && args[0] === "restart") seen.anon = held();
      return undefined;
    });
    await uninstallCommand(makeCtx({ sys }).ctx, parseArgs(["uninstall", "--yes"]));
    expect(seen.watchdog).toEqual({ watchdog: false, publish: false, state: false });
    expect(seen.anon).toEqual({ watchdog: true, publish: false, state: false });
    expect(seen.webroot).toEqual({ watchdog: true, publish: true, state: false });
    expect(seen.state).toEqual({ watchdog: true, publish: false, state: true });
    expect([WATCHDOG_LOCK, PUBLISH_LOCK, STATE_LOCK].map((l) => sys.nodes.has(l))).toEqual([false, false, false]);
  });

  test("a successful unapply removes the anonrc backup with the state folder, and nothing is copied out", async () => {
    const sys = await installed();
    expect(await uninstallCommand(makeCtx({ sys }).ctx, parseArgs(["uninstall", "--yes"]))).toBe(0);
    expect(await sys.exists(PATHS.anonrcBackup)).toBe(false);
    expect(await sys.exists(ANONRC_KEPT_BACKUP)).toBe(false);
  });

  test("anon rejecting what is left: no restart, the backup is copied to /var/backups (0600), the path printed", async () => {
    const sys = await installed({ anonRejects: true });
    const t = makeCtx({ sys });
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]))).toBe(1);
    expect(sys.commands()).not.toContain("systemctl restart anon@default");
    expect(sys.text(ANONRC_KEPT_BACKUP)).toBe(USER_ANONRC);
    expect(sys.node(ANONRC_KEPT_BACKUP)).toMatchObject({ mode: 0o600 });
    const out = t.out.join("\n") + t.err.join("\n");
    expect(out).toContain(ANONRC_KEPT_BACKUP);
    expect(out).toContain(`diff ${ANONRC_KEPT_BACKUP} ${PATHS.anonrc}`);
    expect(sys.text(PATHS.anonrc)).toBe(USER_ANONRC); // never restored by itself
    await expectEverythingButKeysGone(sys);
  });

  test("B12: the AnonrcError path ends with \"Done, with the warning above.\"", async () => {
    const t = makeCtx({ sys: await installed({ anonRejects: true }) });
    await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]));
    expect(t.out.at(-1)).toStartWith("Done, with the warning above.");
  });

  test("B12: an nginx failure is a warning; the rest still goes; exit 1", async () => {
    const sys = await installed();
    sys.onExec((cmd, args) => (cmd === "nginx" && args[0] === "-t" ? { code: 1, stdout: "", stderr: "nginx: [emerg] bad" } : undefined));
    const t = makeCtx({ sys });
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]))).toBe(1);
    expect(t.err.join("\n")).toContain("nginx rejected");
    expect(await sys.exists(PATHS.webRoot)).toBe(false);
    expect(await sys.exists(PATHS.stateDir)).toBe(false);
    expect(t.out.at(-1)).toStartWith("Done, with the warning above.");
  });

  test("B12: a corrupt state file gets an uninstall-specific hint", async () => {
    const sys = (await installed()).seedFile(PATHS.stateFile, "{oops", 0o600);
    await expect(uninstallCommand(makeCtx({ sys }).ctx, parseArgs(["uninstall", "--yes"]))).rejects.toThrow(
      /uninstall needs it to know whether to turn nginx's default site back on.*run uninstall again/,
    );
  });

  test("B14: nginx files or watchdog units that are not anyone-host's are left alone, with a warning", async () => {
    const sys = (await installed()).seedFile(PATHS.nginxSiteAvailable, "server { listen 80; }\n").seedFile(PATHS.watchdogTimer, "[Timer]\nOnCalendar=daily\n");
    const t = makeCtx({ sys });
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]))).toBe(1);
    expect(sys.text(PATHS.nginxSiteAvailable)).toBe("server { listen 80; }\n");
    expect(await sys.exists(PATHS.nginxSiteEnabled)).toBe(true);
    expect(sys.text(PATHS.watchdogTimer)).toBe("[Timer]\nOnCalendar=daily\n");
    expect(await sys.exists(PATHS.watchdogService)).toBe(true);
    expect(sys.commands().filter((c) => c.includes("anyone-host-watchdog"))).toEqual([]);
    const err = t.err.join("\n");
    expect(err).toContain(`${PATHS.nginxSiteAvailable} was not written by anyone-host`);
    expect(err).toContain(`${PATHS.watchdogTimer} was not written by anyone-host`);
  });

  test("an earlier kept backup is never overwritten: a timestamp suffix is added", async () => {
    const sys = (await installed({ anonRejects: true })).seedFile(ANONRC_KEPT_BACKUP, "older", 0o600);
    const t = makeCtx({ sys });
    await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]));
    expect(sys.text(ANONRC_KEPT_BACKUP)).toBe("older");
    const stamped = `${ANONRC_KEPT_BACKUP}.20261128T120000Z`;
    expect(sys.text(stamped)).toBe(USER_ANONRC);
    expect(t.out.join("\n") + t.err.join("\n")).toContain(stamped);
  });

  test("running it again after it finished, or after an interruption, is safe", async () => {
    const sys = await installed();
    await uninstallCommand(makeCtx({ sys }).ctx, parseArgs(["uninstall", "--yes"]));
    sys.calls.length = 0;
    const t = makeCtx({ sys });
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]))).toBe(0);
    expect(sys.commands()).toEqual([]); // nothing left to do

    // Interrupted after the nginx step: the state (with disabledDefaultSite) is still there.
    const half = await installed();
    await half.rm(PATHS.watchdogTimer);
    await half.rm(PATHS.watchdogService);
    await half.writeFile(PATHS.anonrc, USER_ANONRC, 0o644);
    await half.rm(PATHS.nginxSiteEnabled);
    await half.rm(PATHS.nginxSiteAvailable);
    await half.symlink(PATHS.nginxDefaultAvailable, PATHS.nginxDefaultEnabled);
    half.calls.length = 0;
    expect(await uninstallCommand(makeCtx({ sys: half }).ctx, parseArgs(["uninstall", "--yes"]))).toBe(0);
    await expectEverythingButKeysGone(half);
    // B6: the state folder was still there, so anon (maybe still serving the old block) and nginx are refreshed.
    expect(half.commands()).toEqual([
      [PATHS.anonBin, ...VERIFY_ARGS].join(" "), // never restart anon onto a config it rejects
      "systemctl try-restart anon@default",
      "nginx -t",
      "systemctl try-reload-or-restart nginx",
    ]);
    expect(half.calls.find((c) => c.args[0] === "try-restart")!.opts?.timeoutMs).toBe(TIMEOUTS.systemctlChange);
  });

  test("a re-run verifies anon's config before try-restart; a rejected config is marked, not restarted", async () => {
    const sys = await installed();
    // First run killed during unapply's verify: the block is already gone, anon was not restarted.
    let reached!: () => void;
    const hung = new Promise<void>((r) => (reached = r));
    const exec = sys.exec.bind(sys);
    sys.exec = (cmd, args, o) => {
      if (cmd === PATHS.anonBin && args.includes("--verify-config")) {
        sys.exec = exec;
        reached();
        return new Promise(() => {});
      }
      return exec(cmd, args, o);
    };
    void uninstallCommand(makeCtx({ sys }).ctx, parseArgs(["uninstall", "--yes"]));
    await hung;
    for (const l of [WATCHDOG_LOCK, STATE_LOCK, PUBLISH_LOCK]) sys.nodes.delete(l);
    expect(sys.text(PATHS.anonrc)).toBe(USER_ANONRC);

    sys.onExec((cmd, args) => (cmd === PATHS.anonBin && args.includes("--verify-config") ? { code: 1, stdout: "", stderr: "[warn] bad line" } : undefined));
    sys.calls.length = 0;
    const t = makeCtx({ sys });
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]))).toBe(1);
    const verify = sys.calls.find((c) => c.cmd === PATHS.anonBin)!;
    expect(verify.args).toEqual(VERIFY_ARGS);
    expect(verify.opts?.timeoutMs).toBe(TIMEOUTS.verifyConfig);
    expect(sys.commands().filter((c) => c.startsWith("systemctl") && c.includes("anon@default"))).toEqual([]);
    expect(t.err.join("\n")).toContain("anon was not restarted");
    expect(t.out.at(-1)).toStartWith("Done, with the warning above.");
  });

  test("B6: after an earlier run hit anon's rejection (marker), a re-run does not restart anon", async () => {
    const sys = await installed({ anonRejects: true });
    const first = makeCtx({ sys });
    const rm = sys.rm.bind(sys);
    sys.rm = async (p, o) => {
      if (p === PATHS.stateDir) throw new Error("interrupted"); // killed just before the last step
      return rm(p, o);
    };
    await expect(uninstallCommand(first.ctx, parseArgs(["uninstall", "--yes"]))).rejects.toThrow(/interrupted/);
    sys.rm = rm;
    sys.calls.length = 0;
    expect(await uninstallCommand(makeCtx({ sys }).ctx, parseArgs(["uninstall", "--yes"]))).toBe(0);
    expect(sys.commands()).not.toContain("systemctl try-restart anon@default");
    expect(await sys.exists(PATHS.stateDir)).toBe(false);
  });

  test("a wrong typed confirmation keeps the keys", async () => {
    const sys = await installed();
    const t = makeCtx({ sys, interactive: true, answers: ["y", "", "y", "yes"] });
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall"]))).toBe(0);
    expect(await sys.exists(`${PATHS.hsDir}/hs_ed25519_secret_key`)).toBe(true);
    expect(t.out.join("\n")).toContain(`Kept your site keys in ${PATHS.hsDir}`);
  });

  test("no to the first key question: the second is never asked", async () => {
    const sys = await installed();
    const t = makeCtx({ sys, interactive: true, answers: ["y", "", "n"] });
    await uninstallCommand(t.ctx, parseArgs(["uninstall"]));
    expect(t.asked.length).toBe(3);
    expect(await sys.exists(PATHS.hsDir)).toBe(true);
  });

  test("--yes without a terminal removes everything except the keys", async () => {
    const sys = await installed();
    const t = makeCtx({ sys, interactive: false });
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]))).toBe(0);
    await expectEverythingButKeysGone(sys);
    expect(await sys.exists(`${PATHS.hsDir}/hs_ed25519_secret_key`)).toBe(true);
    expect(t.out.join("\n")).toContain("two confirmations in a terminal");
  });

  test("without --yes and without a terminal it refuses and changes nothing", async () => {
    const sys = await installed();
    const before = sys.paths();
    await expect(uninstallCommand(makeCtx({ sys }).ctx, parseArgs(["uninstall"]))).rejects.toThrow(/--yes/);
    expect(sys.paths()).toEqual(before);
  });

  test("--yes in a terminal still asks both key questions", async () => {
    const sys = await installed();
    const t = makeCtx({ sys, interactive: true, answers: ["", "n"] });
    await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]));
    expect(t.asked[1]).toContain("Delete the site keys?");
    expect(await sys.exists(PATHS.hsDir)).toBe(true);
  });

  test("offers a backup first and makes it, before anything is removed", async () => {
    const sys = await installed();
    const t = makeCtx({ sys, interactive: true, answers: ["y", "/root/keys.tar", "n"] });
    await uninstallCommand(t.ctx, parseArgs(["uninstall"]));
    expect(sys.commands()[0]).toMatch(new RegExp(`^tar -C /var/lib/anon -cf ${PATHS.stateTmpDir}/keys-\\d+-[0-9a-f-]{36}\\.tar anyone-site$`));
    expect(sys.text("/root/keys.tar")).toBe("");
    expect(await sys.exists(PATHS.hsDir)).toBe(true);
  });

  describe("the backup answer (E2E run 1: \"n\" was saved as /root/n)", () => {
    /** Runs uninstall with these answers to the backup question, keeping the keys. */
    const answer = async (...backup: string[]) => {
      const sys = await installed();
      const t = makeCtx({ sys, interactive: true, answers: ["y", ...backup, "n"] });
      expect(await uninstallCommand(t.ctx, parseArgs(["uninstall"]))).toBe(0);
      return { sys, t, tars: sys.commands().filter((c) => c.startsWith("tar ")) };
    };

    test("the question says a full path is needed", async () => {
      const { t } = await answer("");
      expect(t.asked[1]).toBe(BACKUP_QUESTION);
      expect(BACKUP_QUESTION).toContain("full path");
      expect(BACKUP_QUESTION).toContain("press Enter to skip");
    });

    for (const word of ["n", "N", "no", "No", "NO", "skip", "Skip", "  n  "]) {
      test(`"${word}" skips the backup without asking again`, async () => {
        const { sys, t, tars } = await answer(word);
        expect(tars).toEqual([]);
        expect(await sys.exists(`/root/${word.trim()}`)).toBe(false);
        expect(t.asked.filter((q) => q === BACKUP_QUESTION)).toHaveLength(1);
        expect(t.asked[2]).toContain("Delete the site keys?");
      });
    }

    test("an absolute path is used", async () => {
      const { sys, tars } = await answer("/root/keys.tar");
      expect(tars).toHaveLength(1);
      expect(await sys.exists("/root/keys.tar")).toBe(true);
    });

    test("a relative path is asked again once, then a full path is used", async () => {
      const { sys, t, tars } = await answer("keys.tar", "/root/keys.tar");
      expect(t.out.join("\n")).toContain(BACKUP_NOT_ABSOLUTE);
      expect(t.asked.filter((q) => q === BACKUP_QUESTION)).toHaveLength(2);
      expect(tars).toHaveLength(1);
      expect(await sys.exists("/root/keys.tar")).toBe(true);
      expect(await sys.exists("/root/keys.tar.tar")).toBe(false);
    });

    test("a relative path asked again can be skipped with n", async () => {
      const { tars, t } = await answer("keys.tar", "n");
      expect(tars).toEqual([]);
      expect(t.out.join("\n")).not.toContain("No backup saved");
    });

    test("two answers that are not full paths: no backup, and it says so", async () => {
      const { sys, t, tars } = await answer("keys.tar", "~/keys.tar");
      expect(tars).toEqual([]);
      expect(t.asked.filter((q) => q === BACKUP_QUESTION)).toHaveLength(2);
      expect(t.out.join("\n")).toContain('No backup saved: "~/keys.tar" is not a full path');
      expect(await sys.exists("/root/keys.tar")).toBe(false);
      expect(await sys.exists(PATHS.hsDir)).toBe(true); // kept: the owner answered no to deleting
    });
  });

  test("a backup that fails stops the uninstall before any change", async () => {
    const sys = await installed();
    const t = makeCtx({ sys, interactive: true, answers: ["y", "/nope/keys.tar", "y", "delete my keys"] });
    await expect(uninstallCommand(t.ctx, parseArgs(["uninstall"]))).rejects.toThrow(/does not exist/);
    expect(await sys.exists(PATHS.watchdogTimer)).toBe(true);
    expect(await sys.exists(PATHS.hsDir)).toBe(true);
  });

  test("saying no at the start changes nothing", async () => {
    const sys = await installed();
    const before = sys.paths();
    const t = makeCtx({ sys, interactive: true, answers: ["n"] });
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall"]))).toBe(1);
    expect(sys.paths()).toEqual(before);
    expect(sys.calls).toEqual([]);
  });

  test("waits for a watchdog run in progress before changing anon", async () => {
    const sys = (await installed()).seedDir(RUN_DIR, 0o700).seedFile(WATCHDOG_LOCK, "1 1\n", 0o600);
    setTimeout(() => sys.nodes.delete(WATCHDOG_LOCK), 30);
    const t = makeCtx({ sys });
    expect(await uninstallCommand(t.ctx, parseArgs(["uninstall", "--yes"]))).toBe(0);
    expect(t.out.join("\n")).toContain(WATCHDOG_WAIT_NOTE);
    expect(WATCHDOG_WAIT_NOTE).toBe("Waiting for a watchdog check in progress to finish (up to 17 minutes)...");
  });

  test("needs root", async () => {
    await expect(uninstallCommand(makeCtx({ uid: 1000 }).ctx, parseArgs(["uninstall", "--yes"]))).rejects.toThrow(/needs root/);
  });
});
