import { describe, expect, test } from "bun:test";
import { WATCHDOG_WAIT_NOTE } from "../src/watchdog";
import { LIVE_SIGNERS } from "@anyone-tools/hosts-list";
import { parseArgs } from "../src/cli";
import {
  KEPT_KEYS_NOTE,
  makeSetupCommand,
  PRIVACY_NOTE,
  REFRESH_MIN_INTERVAL_MS,
  SITE_POLL_MS,
  SITE_WAIT_KEPT_KEYS_MS,
  SITE_WAIT_MS,
  TMUX_HINT,
} from "../src/commands/setup";
import { sha256Hex } from "../src/hash";
import { uninstallCommand } from "../src/commands/uninstall";
import { PATHS, PUBLISH_LOCK, RUN_DIR, STATE_LOCK, WATCHDOG_LOCK } from "../src/paths";
import { defaultState, loadState, RESTART_BACKOFF_INITIAL_MS, saveState } from "../src/state";
import { anonrcBlock, VERIFY_ARGS } from "../src/system/anonrc";
import { ANON_KEY_URL } from "../src/system/packages";
import { watchdogTimerUnit } from "../src/system/systemd";
import { fakeNet } from "./helpers/fake-net";
import { makeCtx } from "./helpers/ctx";
import { FakeSys } from "./helpers/fake-sys";

const ADDRESS = LIVE_SIGNERS[0];
const KEY = new TextEncoder().encode("-----BEGIN PGP PUBLIC KEY BLOCK-----\ntest\n-----END PGP PUBLIC KEY BLOCK-----\n");
const setup = makeSetupCommand({ anonKeySha256: sha256Hex(KEY) });
const STOCK_ANONRC = "## Configuration file for a typical Anon user\n#SocksPort 9050\n";
const NOBLE = 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nVERSION_CODENAME=noble\nID=ubuntu\n';
const ALERTS_ON = { enabled: true, server: "https://ntfy.sh", topic: "abcdefghijklmnopqrstuvwx" };

/** A fresh Ubuntu machine. apt-get install creates the stock anonrc and nginx's default site; restarting anon creates the hostname file. */
interface MachineOpts {
  /** null: apt-get install creates no anonrc. */
  anonrc?: string | null;
  createsHostname?: boolean;
  nginxTest?: number;
  osRelease?: string;
  failTimer?: boolean;
  /** How anon's restart leaves the hostname file: a symlink to an address file, or 300 bytes. */
  hostnameAs?: "link" | "big";
}
function machine(opts: MachineOpts = {}) {
  const sys = new FakeSys().seedFile(PATHS.osRelease, opts.osRelease ?? NOBLE);
  sys.onExec((cmd, args) => {
    if (cmd === "apt-get" && args.includes("install")) {
      if (opts.anonrc !== null && !sys.node(PATHS.anonrc)) sys.seedFile(PATHS.anonrc, opts.anonrc ?? STOCK_ANONRC);
      sys.seedFile(PATHS.nginxDefaultAvailable, "server { listen 80 default_server; }\n");
      if (!sys.node(PATHS.nginxDefaultEnabled)) sys.seedLink(PATHS.nginxDefaultEnabled, PATHS.nginxDefaultAvailable);
    }
    if (cmd === PATHS.anonBin && args[0] === "--version") return { code: 0, stdout: "Anon version 0.4.10.2-live.\n", stderr: "" };
    if (cmd === "systemctl" && args[0] === "restart" && args[1] === "anon@default" && (opts.createsHostname ?? true)) {
      if (opts.hostnameAs === "link") {
        sys.seedFile("/tmp/elsewhere", `${ADDRESS}\n`, 0o644);
        sys.seedLink(PATHS.hsHostname, "/tmp/elsewhere");
      } else if (opts.hostnameAs === "big") sys.seedFile(PATHS.hsHostname, `${ADDRESS}${" ".repeat(300)}\n`, 0o600);
      else sys.seedFile(PATHS.hsHostname, `${ADDRESS}\n`, 0o600);
    }
    if (cmd === "nginx" && args[0] === "-t") return { code: opts.nginxTest ?? 0, stdout: "", stderr: "nginx: [emerg] test failed" };
    if (opts.failTimer && cmd === "systemctl" && args[0] === "enable" && args[1] === "--now") return { code: 1, stdout: "", stderr: "Failed to enable unit" };
    return undefined;
  });
  return sys;
}
const keyNet = (inUse: number[] = []) =>
  fakeNet({ get: (url) => (url === ANON_KEY_URL ? { status: 200, body: KEY } : { status: 404, body: new Uint8Array() }), inUse });
const yes = parseArgs(["setup", "--yes", "--accept-anyone-terms"]);
/** apt-get's -o options are left out, to keep the order readable. */
const summary = (sys: FakeSys) =>
  sys.commands().map((c) => (c.startsWith("apt-get ") ? `apt-get ${c.includes(" install ") ? "install" : "update"}` : c));

describe("setup", () => {
  test("non-interactive happy path: every step, in order", async () => {
    const sys = machine();
    const t = makeCtx({ sys, net: keyNet() });
    expect(await setup(t.ctx, yes)).toBe(0);
    expect(summary(sys)).toEqual([
      "debconf-set-selections",
      "apt-get update",
      "apt-get install",
      `${PATHS.anonBin} --version`,
      [PATHS.anonBin, ...VERIFY_ARGS].join(" "), // the existing anonrc
      [PATHS.anonBin, ...VERIFY_ARGS].join(" "), // with our block
      "nginx -t",
      "systemctl enable nginx",
      "systemctl reload-or-restart nginx",
      "systemctl enable anon",
      "systemctl restart anon@default",
      "systemctl daemon-reload",
      "systemctl enable --now anyone-host-watchdog.timer",
    ]);
    expect(sys.calls.find((c) => c.cmd === "apt-get" && c.args.includes("install"))!.args.slice(-4)).toEqual(["-y", "--no-install-recommends", "anon", "nginx"]);
    expect(sys.text(PATHS.anonrc)).toBe(`${STOCK_ANONRC}\n${anonrcBlock(8091)}`);
    expect(sys.text(PATHS.anonrcBackup)).toBe(STOCK_ANONRC);
    expect(await sys.exists(PATHS.nginxDefaultEnabled)).toBe(false);
    expect(await sys.exists(PATHS.watchdogTimer)).toBe(true);
    expect(await loadState(sys)).toMatchObject({ port: 8091, address: ADDRESS, disabledDefaultSite: true, alerts: { enabled: false } });
    expect(sys.text(`${PATHS.siteSource}/index.html`)).toContain("My .anyone site");
    expect(await sys.readlink(PATHS.currentLink)).toMatch(/^releases\//);
    const out = t.out.join("\n");
    expect(out).toContain(PRIVACY_NOTE);
    expect(out).toContain(TMUX_HINT);
    expect(out).toContain("Continue? yes (--yes)");
    expect(out).toContain(`http://${ADDRESS}`);
    expect(out).toContain("token.ANYONE.ANYONE.ANYONE.address");
    expect(out).toContain("backup-keys");
    expect(await sys.exists(WATCHDOG_LOCK)).toBe(false);
    expect(await sys.exists(STATE_LOCK)).toBe(false);
  });

  test("holds WATCHDOG_LOCK while it changes anon, nginx and the state, never STATE_LOCK across a step", async () => {
    const sys = machine();
    const seen: { cmd: string; watchdog: boolean; state: boolean }[] = [];
    sys.onExec((cmd, args) => {
      seen.push({ cmd: [cmd, ...args].slice(0, 2).join(" "), watchdog: sys.nodes.has(WATCHDOG_LOCK), state: sys.nodes.has(STATE_LOCK) });
      return undefined;
    });
    expect(await setup(makeCtx({ sys, net: keyNet() }).ctx, yes)).toBe(0);
    const at = (c: string) => seen.find((s) => s.cmd === c)!;
    expect(at("apt-get -o").watchdog).toBe(false); // packages come first, before the lock
    expect(at("nginx -t").watchdog).toBe(true);
    expect(at("systemctl restart").watchdog).toBe(true);
    expect(seen.every((s) => !s.state)).toBe(true);
  });

  test("waits for a watchdog run in progress, and says so", async () => {
    const sys = machine().seedDir(RUN_DIR, 0o700).seedFile(WATCHDOG_LOCK, "1 1\n", 0o600);
    setTimeout(() => sys.nodes.delete(WATCHDOG_LOCK), 30);
    const t = makeCtx({ sys, net: keyNet() });
    expect(await setup(t.ctx, yes)).toBe(0);
    expect(t.out.join("\n")).toContain(WATCHDOG_WAIT_NOTE);
    expect(WATCHDOG_WAIT_NOTE).toBe("Waiting for a watchdog check in progress to finish (up to 17 minutes)...");
  });

  test("not root: exits before touching anything", async () => {
    const sys = machine();
    const before = sys.paths();
    const t = makeCtx({ sys, net: keyNet(), uid: 1000 });
    await expect(setup(t.ctx, yes)).rejects.toThrow(/needs root/);
    expect(sys.calls).toEqual([]);
    expect(sys.paths()).toEqual(before);
    expect(t.net.gets).toEqual([]);
  });

  test("an unsupported release exits before touching anything", async () => {
    const sys = machine({ osRelease: 'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nVERSION_CODENAME=trixie\nID=debian\n' });
    const t = makeCtx({ sys, net: keyNet() });
    await expect(setup(t.ctx, yes)).rejects.toThrow(/trixie/);
    expect(sys.calls).toEqual([]);
  });

  test("a corrupt state file stops setup before any change", async () => {
    const sys = machine().seedFile(PATHS.stateFile, "{oops", 0o600);
    await expect(setup(makeCtx({ sys, net: keyNet() }).ctx, yes)).rejects.toThrow(/not valid JSON/);
    expect(sys.calls).toEqual([]);
  });

  test("an unknown --template is refused before any change", async () => {
    const sys = machine();
    await expect(setup(makeCtx({ sys, net: keyNet() }).ctx, parseArgs(["setup", "--yes", "--accept-anyone-terms", "--template", "shop"]))).rejects.toThrow(
      /personal, blog or links/,
    );
    expect(sys.calls).toEqual([]);
  });

  test("declining the Anyone terms stops before the repository is added", async () => {
    const sys = machine();
    const t = makeCtx({ sys, net: keyNet(), interactive: true, answers: ["y", "n"] });
    expect(await setup(t.ctx, parseArgs(["setup"]))).toBe(1);
    expect(t.asked[1]).toContain("Anyone terms");
    expect(sys.calls).toEqual([]);
    expect(await sys.exists(PATHS.aptSource)).toBe(false);
  });

  test("--yes never accepts the terms: without a terminal it refuses, in a terminal it still asks", async () => {
    const t = makeCtx({ sys: machine(), net: keyNet() });
    await expect(setup(t.ctx, parseArgs(["setup", "--yes"]))).rejects.toThrow(/--accept-anyone-terms/);
    expect(t.sys.calls).toEqual([]);
    const t2 = makeCtx({ sys: machine(), net: keyNet(), interactive: true, answers: ["n"] });
    expect(await setup(t2.ctx, parseArgs(["setup", "--yes"]))).toBe(1);
    expect(t2.asked).toEqual(["Do you accept the Anyone terms? [y/N] "]);
  });

  test("an existing relay config is refused, and nginx is never touched", async () => {
    const sys = machine({ anonrc: "ORPort 9001\nNickname myrelay\n" });
    const t = makeCtx({ sys, net: keyNet() });
    expect(await setup(t.ctx, yes)).toBe(1);
    expect(t.err.join("\n")).toContain("relay settings");
    expect(sys.text(PATHS.anonrc)).toBe("ORPort 9001\nNickname myrelay\n");
    expect(await sys.exists(PATHS.nginxSiteAvailable)).toBe(false);
  });

  test("nginx -t failing rolls back the anon config and reloads anon; packages stay; no state is saved", async () => {
    const sys = machine({ nginxTest: 1 });
    const t = makeCtx({ sys, net: keyNet() });
    expect(await setup(t.ctx, yes)).toBe(1);
    expect(sys.text(PATHS.anonrc)).toBe(STOCK_ANONRC);
    expect(sys.commands().at(-1)).toBe("systemctl try-restart anon@default"); // drops our hidden service if anon runs
    expect(await sys.exists(PATHS.nginxSiteAvailable)).toBe(false);
    expect(await sys.readlink(PATHS.nginxDefaultEnabled)).toBe(PATHS.nginxDefaultAvailable);
    expect(await sys.exists(PATHS.watchdogTimer)).toBe(false);
    expect(await sys.exists(PATHS.stateFile)).toBe(false);
    const err = t.err.join("\n");
    expect(err).toContain("nginx rejected");
    expect(err).toContain("Rolled back: nginx default site, nginx site, anon config");
    expect(err).toContain("Running setup again is safe");
    expect(await sys.exists(WATCHDOG_LOCK)).toBe(false);
  });

  test("the hostname file is read without following a symlink (final review M2)", async () => {
    const sys = machine({ hostnameAs: "link" });
    const t = makeCtx({ sys, net: keyNet() });
    expect(await setup(t.ctx, yes)).toBe(1);
    expect(t.err.join("\n")).toContain(`could not read ${PATHS.hsHostname}`);
    expect(t.err.join("\n")).toContain("ELOOP");
    expect((await loadState(sys)).address).toBeNull();
  });

  test("a hostname file over 256 bytes is refused (final review M2)", async () => {
    const sys = machine({ hostnameAs: "big" });
    const t = makeCtx({ sys, net: keyNet() });
    expect(await setup(t.ctx, yes)).toBe(1);
    expect(t.err.join("\n")).toContain("EFBIG");
  });

  test("no hostname within 2 minutes: rolls back anon and nginx and points at the journal", async () => {
    const sys = machine({ createsHostname: false });
    const t = makeCtx({ sys, net: keyNet() });
    expect(await setup(t.ctx, yes)).toBe(1);
    expect(t.err.join("\n")).toContain("journalctl -u anon@default");
    expect(t.err.join("\n")).toContain("Rolled back: nginx default site, nginx site, anon config");
    expect(sys.commands().at(-1)).toBe("systemctl restart anon@default"); // this run restarted anon: restart it again without our block
    expect(sys.text(PATHS.anonrc)).toBe(STOCK_ANONRC);
    expect(await sys.exists(PATHS.nginxSiteAvailable)).toBe(false);
  });

  test("a watchdog that existed before this run is not removed by the rollback", async () => {
    const fresh = machine({ failTimer: true });
    expect(await setup(makeCtx({ sys: fresh, net: keyNet() }).ctx, yes)).toBe(1);
    expect(await fresh.exists(PATHS.watchdogTimer)).toBe(false); // ours: removed

    // A finished setup's watchdog (an unfinished setup's leftovers are its own: B1, below).
    const sys = machine({ failTimer: true }).seedFile(PATHS.watchdogTimer, watchdogTimerUnit());
    await saveState(sys, { ...defaultState(), port: 8091, address: ADDRESS });
    const t = makeCtx({ sys, net: keyNet() });
    expect(await setup(t.ctx, yes)).toBe(1);
    expect(await sys.exists(PATHS.watchdogTimer)).toBe(true);
    expect(sys.commands()).not.toContain("systemctl disable --now anyone-host-watchdog.timer");
    expect(t.err.join("\n")).not.toContain("watchdog timer");
  });

  test("a taken port moves to the next one", async () => {
    const sys = machine();
    expect(await setup(makeCtx({ sys, net: keyNet([8091]) }).ctx, yes)).toBe(0);
    expect((await loadState(sys)).port).toBe(8092);
    expect(sys.text(PATHS.anonrc)).toContain("HiddenServicePort 80 127.0.0.1:8092");
  });

  test("running setup twice is safe: one block, same port, existing files republished", async () => {
    const sys = machine();
    expect(await setup(makeCtx({ sys, net: keyNet() }).ctx, yes)).toBe(0);
    const t2 = makeCtx({ sys, net: keyNet([8091]) }); // our own nginx now holds 8091
    expect(await setup(t2.ctx, yes)).toBe(0);
    expect(sys.text(PATHS.anonrc).split("# BEGIN anyone-host").length).toBe(2);
    expect((await loadState(sys)).port).toBe(8091);
    expect(t2.out.join("\n")).toContain("already has files");
  });

  test("a state file holding only alert settings (alerts on before setup): kept, and not offered again", async () => {
    const sys = machine();
    await saveState(sys, { ...defaultState(), alerts: ALERTS_ON });
    const t = makeCtx({ sys, net: keyNet(), interactive: true, answers: ["y", "y", "y", "1", ""] });
    expect(await setup(t.ctx, parseArgs(["setup"]))).toBe(0);
    expect(await loadState(sys)).toMatchObject({ port: 8091, address: ADDRESS, alerts: ALERTS_ON });
    expect(t.asked.some((q) => q.includes("Turn alerts on?"))).toBe(false);
    expect(t.out.join("\n")).toContain("Alerts are already on (https://ntfy.sh)");
  });

  test("interactive: picks the blog template with a title and leaves alerts off", async () => {
    const sys = machine();
    const t = makeCtx({ sys, net: keyNet(), interactive: true, answers: ["y", "y", "y", "2", "Notes from home", "n"] });
    expect(await setup(t.ctx, parseArgs(["setup"]))).toBe(0);
    expect(t.asked[2]).toContain("Turn off nginx's default site?");
    expect(sys.text(`${PATHS.siteSource}/posts/hello.html`)).toContain("Notes from home");
    expect((await loadState(sys)).alerts.enabled).toBe(false);
    expect(t.asked.at(-1)).toContain("Turn alerts on?");
  });

  test("keeping nginx's default site is recorded as not disabled", async () => {
    const sys = machine();
    const t = makeCtx({ sys, net: keyNet(), interactive: true, answers: ["y", "y", "n", "1", "", "n"] });
    expect(await setup(t.ctx, parseArgs(["setup"]))).toBe(0);
    expect(await sys.readlink(PATHS.nginxDefaultEnabled)).toBe(PATHS.nginxDefaultAvailable);
    expect((await loadState(sys)).disabledDefaultSite).toBe(false);
  });

  test("a site that is not reachable within 5 minutes is not a failure", async () => {
    const sys = machine();
    const t = makeCtx({ sys, net: keyNet(), anyone: { probe: async () => ({ up: false, detail: "timeout" }) } });
    expect(await setup(t.ctx, yes)).toBe(0);
    expect(t.out.join("\n")).toContain("Not reachable yet after 5 minutes");
  });
});

describe("setup: reachability wait with fresh or kept keys (E2E run 1)", () => {
  const down = () => {
    let probes = 0;
    return { probe: async () => (probes++, { up: false, detail: "timeout" }), count: () => probes };
  };

  test("fresh keys: no re-use note, the usual wait, and the generic slow-network text", async () => {
    const sys = machine();
    const p = down();
    const t = makeCtx({ sys, net: keyNet(), anyone: { probe: p.probe } });
    expect(await setup(t.ctx, yes)).toBe(0);
    const out = t.out.join("\n");
    expect(out).not.toContain(KEPT_KEYS_NOTE);
    expect(out).toContain("usually 1 to 3 minutes, at most 5");
    expect(out).toContain("Not reachable yet after 5 minutes (timeout). This happens on a slow network");
    expect(p.count()).toBe(SITE_WAIT_MS / SITE_POLL_MS + 1); // at 0 s, every 15 s, and at the limit
  });

  test("kept keys: says the address is re-used, waits up to 15 minutes, and names that reason on a timeout", async () => {
    const sys = machine().seedFile(PATHS.hsHostname, `${ADDRESS}\n`, 0o600);
    const p = down();
    const t = makeCtx({ sys, net: keyNet(), anyone: { probe: p.probe } });
    expect(await setup(t.ctx, yes)).toBe(0);
    const out = t.out.join("\n");
    expect(KEPT_KEYS_NOTE).toBe(
      "Re-using your existing address: the network may still hand out the old copy of your site's record, so it can take a few minutes; anyone-host refreshes the record while waiting.",
    );
    expect(out).toContain(KEPT_KEYS_NOTE);
    expect(SITE_WAIT_KEPT_KEYS_MS).toBe(15 * 60_000);
    expect(out).toContain("with a re-used address this can take up to 15 minutes");
    expect(p.count()).toBe(SITE_WAIT_KEPT_KEYS_MS / SITE_POLL_MS + 1);
    expect(out).toContain("Not reachable yet after 15 minutes (timeout).");
    expect(out).toContain("old copy of your site's record");
    expect(out).not.toContain("This happens on a slow network");
    expect(out).toContain("sudo anyone-host status");
  });

  test("kept keys and a stale descriptor: down until anon is asked to re-fetch it, then reachable", async () => {
    const sys = machine().seedFile(PATHS.hsHostname, `${ADDRESS}\n`, 0o600);
    let refreshed = 0;
    const events: string[] = [];
    const t = makeCtx({
      sys,
      net: keyNet(),
      anyone: {
        probe: async () => {
          const up = refreshed > 0;
          events.push(up ? "probe:up" : "probe:down");
          return up ? { up, detail: "HTTP 200 in 900 ms" } : { up, detail: "Proxy connection timed out" };
        },
        refreshDescriptor: async (a) => {
          expect(a).toBe(ADDRESS);
          refreshed++;
          events.push("refresh");
          return { ok: true, detail: "asked anon to fetch the site's descriptor again" };
        },
      },
    });
    expect(await setup(t.ctx, yes)).toBe(0);
    expect(events).toEqual(["probe:down", "refresh", "probe:up"]);
    const out = t.out.join("\n");
    expect(out).toContain("Reachable through the Anyone network (HTTP 200 in 900 ms)");
    expect(out).toContain("asked anon to fetch your site's record again");
  });

  test("the refresh runs on the first failed poll and then at most once a minute", async () => {
    const sys = machine().seedFile(PATHS.hsHostname, `${ADDRESS}\n`, 0o600);
    const refreshAt: number[] = [];
    const t = makeCtx({
      sys,
      net: keyNet(),
      anyone: {
        probe: async () => ({ up: false, detail: "timeout" }),
        refreshDescriptor: async () => (refreshAt.push(sys.now()), { ok: true, detail: "ok" }),
      },
    });
    expect(await setup(t.ctx, yes)).toBe(0);
    expect(refreshAt.length).toBeGreaterThan(5);
    for (let i = 1; i < refreshAt.length; i++) expect(refreshAt[i]! - refreshAt[i - 1]!).toBeGreaterThanOrEqual(REFRESH_MIN_INTERVAL_MS);
    expect(REFRESH_MIN_INTERVAL_MS).toBe(60_000);
    expect(t.out.join("\n")).toContain("Not reachable yet after 15 minutes");
  });

  test("a refresh that is not available is mentioned once, and the wait goes on as before", async () => {
    const sys = machine().seedFile(PATHS.hsHostname, `${ADDRESS}\n`, 0o600);
    let probes = 0;
    const t = makeCtx({
      sys,
      net: keyNet(),
      anyone: {
        probe: async () => (probes++, { up: false, detail: "timeout" }),
        refreshDescriptor: async () => ({ ok: false, detail: "not available: /run/anon/control (ENOENT)" }),
      },
    });
    expect(await setup(t.ctx, yes)).toBe(0);
    expect(probes).toBe(SITE_WAIT_KEPT_KEYS_MS / SITE_POLL_MS + 1);
    expect(t.out.filter((l) => l.includes("could not ask anon to fetch your site's record again")).length).toBe(1);
  });

  test("kept keys and reachable at once: the note, then reachable", async () => {
    const sys = machine().seedFile(PATHS.hsHostname, `${ADDRESS}\n`, 0o600);
    const t = makeCtx({ sys, net: keyNet() });
    expect(await setup(t.ctx, yes)).toBe(0);
    const out = t.out.join("\n");
    expect(out).toContain(KEPT_KEYS_NOTE);
    expect(out).toContain("Reachable through the Anyone network");
    expect(out.indexOf(KEPT_KEYS_NOTE)).toBeLessThan(out.indexOf("Reachable through the Anyone network"));
  });
});

/** Makes the first matching exec hang forever, as if the process were killed there. Resolves when reached. */
function hangAtExec(sys: FakeSys, match: (cmd: string, args: string[]) => boolean): Promise<void> {
  return new Promise((reached) => {
    const exec = sys.exec.bind(sys);
    sys.exec = (cmd, args, o) => {
      if (match(cmd, args)) {
        sys.exec = exec;
        reached();
        return new Promise(() => {});
      }
      return exec(cmd, args, o);
    };
  });
}
/** As above, for the rename that saves the finished state (the address in it). */
function hangAtFinalSave(sys: FakeSys): Promise<void> {
  return new Promise((reached) => {
    const rename = sys.rename.bind(sys);
    sys.rename = (from, to) => {
      if (to === PATHS.stateFile && sys.text(from).includes(ADDRESS)) {
        sys.rename = rename;
        reached();
        return new Promise(() => {});
      }
      return rename(from, to);
    };
  });
}
/** A killed process's locks are stale (its pid is dead): realSys takes them over; FakeSys needs them removed. */
function killed(sys: FakeSys) {
  for (const l of [WATCHDOG_LOCK, STATE_LOCK, PUBLISH_LOCK]) sys.nodes.delete(l);
}

describe("interrupted setup converges on a re-run (Phase 5b review, B1)", () => {
  let verifies = 0;
  const points: [string, (sys: FakeSys) => Promise<void>][] = [
    ["after anonrc", (sys) => ((verifies = 0), hangAtExec(sys, (c, a) => c === PATHS.anonBin && a.includes("--verify-config") && ++verifies === 2))],
    ["after nginx", (sys) => hangAtExec(sys, (c, a) => c === "systemctl" && a[0] === "enable" && a[1] === "anon")],
    ["after the watchdog", (sys) => hangAtFinalSave(sys)],
  ];
  for (const [name, interrupt] of points) {
    test(`${name}: a re-run that succeeds keeps port 8091 and one block`, async () => {
      const sys = machine();
      const reached = interrupt(sys);
      void setup(makeCtx({ sys, net: keyNet() }).ctx, yes);
      await reached;
      killed(sys);
      const t = makeCtx({ sys, net: keyNet([8091]) }); // our own leftover nginx site holds 8091 now
      expect(await setup(t.ctx, yes)).toBe(0);
      expect(sys.text(PATHS.anonrc)).toBe(`${STOCK_ANONRC}\n${anonrcBlock(8091)}`);
      expect(await loadState(sys)).toMatchObject({ port: 8091, address: ADDRESS, disabledDefaultSite: true });
      expect(sys.text(PATHS.nginxSiteAvailable)).toContain("listen 127.0.0.1:8091;");
    });

    test(`${name}: a re-run that fails rolls everything back`, async () => {
      const opts: MachineOpts = {};
      const sys = machine(opts);
      const reached = interrupt(sys);
      void setup(makeCtx({ sys, net: keyNet() }).ctx, yes);
      await reached;
      killed(sys);
      opts.nginxTest = 1;
      const t = makeCtx({ sys, net: keyNet([8091]) });
      expect(await setup(t.ctx, yes)).toBe(1);
      expect(sys.text(PATHS.anonrc)).toBe(STOCK_ANONRC);
      expect(await sys.exists(PATHS.nginxSiteAvailable)).toBe(false);
      expect(await sys.exists(PATHS.nginxSiteEnabled)).toBe(false);
      expect(await sys.readlink(PATHS.nginxDefaultEnabled)).toBe(PATHS.nginxDefaultAvailable);
      expect(await sys.exists(PATHS.watchdogTimer)).toBe(false);
      const s = await loadState(sys);
      expect(s.address).toBeNull();
      expect(s.disabledDefaultSite).toBe(false);
      expect(await sys.exists(WATCHDOG_LOCK)).toBe(false);
    });
  }
});

describe("Phase 5b review: default site, prompts, backoff, no anonrc, alerts", () => {
  test("B2: the flag is saved before the default site goes; uninstall after an interruption turns it back on", async () => {
    const sys = machine();
    const reached = hangAtExec(sys, (c, a) => c === "nginx" && a[0] === "-t");
    void setup(makeCtx({ sys, net: keyNet() }).ctx, yes);
    await reached;
    killed(sys);
    expect(await sys.exists(PATHS.nginxDefaultEnabled)).toBe(false);
    expect((await loadState(sys)).disabledDefaultSite).toBe(true);
    expect(await uninstallCommand(makeCtx({ sys }).ctx, parseArgs(["uninstall", "--yes"]))).toBe(0);
    expect(await sys.readlink(PATHS.nginxDefaultEnabled)).toBe(PATHS.nginxDefaultAvailable);
    expect(sys.text(PATHS.anonrc)).toBe(STOCK_ANONRC);
  });

  test("B3: every prompt comes before the watchdog lock and before any change to anon or nginx", async () => {
    const sys = machine();
    const t = makeCtx({ sys, net: keyNet(), interactive: true, answers: ["y", "y", "y", "1", "", "n"] });
    const atPrompt: { q: string; lock: boolean; anonrcChanged: boolean; nginx: boolean }[] = [];
    const prompt = t.ctx.io.prompt;
    t.ctx.io.prompt = async (q) => {
      atPrompt.push({
        q,
        lock: sys.nodes.has(WATCHDOG_LOCK),
        anonrcChanged: sys.node(PATHS.anonrc) !== undefined && sys.text(PATHS.anonrc).includes("BEGIN anyone-host"),
        nginx: sys.nodes.has(PATHS.nginxSiteAvailable),
      });
      return prompt(q);
    };
    expect(await setup(t.ctx, parseArgs(["setup"]))).toBe(0);
    expect(atPrompt.every((p) => !p.lock)).toBe(true);
    const def = atPrompt.find((p) => p.q.includes("default site"))!;
    expect(def).toMatchObject({ anonrcChanged: false, nginx: false });
  });

  test("B5: setup starts the restart backoff, so the first watchdog runs do not restart a site still publishing", async () => {
    const sys = machine();
    expect(await setup(makeCtx({ sys, net: keyNet() }).ctx, yes)).toBe(0);
    expect(await loadState(sys)).toMatchObject({ lastRestartAt: sys.now(), restartBackoffMs: RESTART_BACKOFF_INITIAL_MS });
  });

  test("B9: no anonrc before setup: ours is the whole file; a rollback removes it and stops anon", async () => {
    const ok = machine({ anonrc: null });
    expect(await setup(makeCtx({ sys: ok, net: keyNet() }).ctx, yes)).toBe(0);
    expect(ok.text(PATHS.anonrc)).toBe(anonrcBlock(8091));

    const sys = machine({ anonrc: null, nginxTest: 1 });
    expect(await setup(makeCtx({ sys, net: keyNet() }).ctx, yes)).toBe(1);
    expect(await sys.exists(PATHS.anonrc)).toBe(false);
    expect(sys.commands().at(-1)).toBe("systemctl stop anon@default");
    expect(sys.commands()).not.toContain("systemctl restart anon@default");
  });

  test("B10: a failure while turning alerts on still prints the address, the UNS steps and the backup reminder", async () => {
    const sys = machine();
    const t = makeCtx({ sys, net: keyNet(), interactive: true, answers: ["y", "y", "y", "1", "", "y"] });
    t.ctx.random = () => {
      throw new Error("no entropy");
    };
    expect(await setup(t.ctx, parseArgs(["setup"]))).toBe(0);
    expect(t.err.join("\n")).toContain("Turning alerts on did not work: no entropy");
    const out = t.out.join("\n");
    expect(out).toContain(`http://${ADDRESS}`);
    expect(out).toContain("token.ANYONE.ANYONE.ANYONE.address");
    expect(out).toContain("backup-keys");
  });
});

test("an owner's own sites-available/anyone-site is never overwritten: setup fails and says so", async () => {
  const mine = "server { listen 80; root /home/me/www; }\n";
  const sys = machine().seedFile(PATHS.nginxSiteAvailable, mine);
  const t = makeCtx({ sys, net: keyNet() });
  expect(await setup(t.ctx, yes)).toBe(1);
  expect(sys.text(PATHS.nginxSiteAvailable)).toBe(mine);
  expect(t.err.join("\n")).toContain(`${PATHS.nginxSiteAvailable} was not written by anyone-host. Move it out of the way, then run setup again`);
  expect(sys.text(PATHS.anonrc)).toBe(STOCK_ANONRC); // rolled back
});

test("an anonrc that was there but empty is written back empty on rollback, not deleted, and anon is not stopped", async () => {
  const sys = machine({ anonrc: "", nginxTest: 1 });
  expect(await setup(makeCtx({ sys, net: keyNet() }).ctx, yes)).toBe(1);
  expect(sys.text(PATHS.anonrcBackup)).toBe("");
  expect(sys.text(PATHS.anonrc)).toBe("");
  expect(sys.commands()).not.toContain("systemctl stop anon@default");
});

test("the rollback report lists anon config only when a block was removed", async () => {
  const sys = machine({ anonrc: "ORPort 9001\n" });
  const t = makeCtx({ sys, net: keyNet() });
  expect(await setup(t.ctx, yes)).toBe(1);
  expect(t.err.join("\n")).toContain("Nothing to roll back.");
  expect(t.err.join("\n")).not.toContain("anon config");
});
