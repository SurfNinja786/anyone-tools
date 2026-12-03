// Keeps the owner guides in docs/host/ in step with the code: every text a guide quotes from
// anyone-host's output, and every command and option it tells the owner to type, must exist.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NTFY_SH_WARNING, SERVER_ALERT } from "../src/alerts";
import { USAGE } from "../src/cli";
import { KEY_WARNING, restoreSteps } from "../src/commands/backup";
import { COMMANDS } from "../src/commands/index";
import { KEPT_KEYS_NOTE, PRIVACY_NOTE, TMUX_HINT } from "../src/commands/setup";
import { ANONRC_KEPT_BACKUP, DELETE_WORDS } from "../src/commands/uninstall";
import { UNS_RECORD_KEY } from "../src/name/uns";
import { PATHS } from "../src/paths";
import { publicKeySpkiBase64 } from "../src/release";
import { FINDING_TEXT } from "../src/site/scan";
import { KEEP_RELEASES } from "../src/site/publish";
import { SYMLINK_RULE } from "../src/site/walk";
import { SUPPORTED_CODENAMES } from "../src/system/detect";
import { RELEASE_PUBLIC_KEY, RELEASE_PUBLIC_KEY_PLACEHOLDER, REPO } from "../src/version";

const DOCS = join(import.meta.dir, "../../../docs/host");
const SRC = join(import.meta.dir, "../src");
const read = (f: string) => readFileSync(join(DOCS, f), "utf8");
const GUIDES = ["README.md", "install.md", "first-site.md", "naming.md", "alerts.md", "keys.md", "troubleshooting.md", "uninstall.md", "privacy.md"];
const all = () => GUIDES.map(read).join("\n");

/** Every .ts file under src, plus the install.sh template: the texts a guide may quote. */
function sourceText(): string {
  const out: string[] = [readFileSync(join(import.meta.dir, "../install.sh"), "utf8")];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name.endsWith(".ts")) out.push(readFileSync(join(dir, e.name), "utf8"));
    }
  };
  walk(SRC);
  return out.join("\n");
}

/** Markdown collapses line breaks; compare texts with runs of whitespace made single spaces. */
const flat = (s: string) => s.replace(/\s+/g, " ");
const contains = (doc: string, text: string) => expect(flat(doc)).toContain(flat(text));

describe("owner guides", () => {
  test("all nine guides exist, and every link between them points to one", () => {
    const text = all();
    for (const m of text.matchAll(/\]\(([a-z-]+\.md)(?:#[a-z0-9-]+)?\)/g)) expect(GUIDES).toContain(m[1]!);
    for (const g of GUIDES.slice(1)) expect(read("README.md")).toContain(`](${g})`);
  });

  test("privacy.md quotes the setup privacy note and the table's answers", () => {
    const p = read("privacy.md");
    contains(p, PRIVACY_NOTE);
    for (const cell of ["the IP is not exposed", "the provider knows its customer", "there is no third party"]) expect(p).toContain(cell);
  });

  test("alerts.md and privacy.md quote the ntfy.sh warning, and alerts.md the alert text", () => {
    contains(read("alerts.md"), NTFY_SH_WARNING);
    contains(read("privacy.md"), NTFY_SH_WARNING);
    contains(read("alerts.md"), SERVER_ALERT.title);
    contains(read("alerts.md"), SERVER_ALERT.body);
  });

  test("naming.md shows the real record key", () => {
    expect(read("naming.md")).toContain(UNS_RECORD_KEY);
  });

  test("keys.md quotes the backup warning and gives exactly the restore steps backup-keys prints", () => {
    const k = read("keys.md");
    contains(k, KEY_WARNING);
    const steps = restoreSteps("/root/anyone-site-keys.tar").split("\n").slice(1).map((l) => l.trim());
    const block = steps.join("\n");
    expect(k.split("\n").map((l) => l.trim()).join("\n")).toContain(block);
  });

  test("uninstall.md shows the exact words to type and where a rejected anonrc is kept", () => {
    const u = read("uninstall.md");
    expect(u).toContain(DELETE_WORDS);
    expect(u).toContain("full path that starts with `/`");
    for (const w of ["`n`", "`no`", "`skip`"]) expect(u).toContain(w);
    expect(u).toContain(ANONRC_KEPT_BACKUP);
    for (const p of [PATHS.aptSource, PATHS.aptKey, PATHS.aptPref]) expect(u).toContain(p);
    expect(u).not.toContain(PATHS.aptKeyLegacy);
    expect(u).toContain("anon anon/terms");
    expect(read("troubleshooting.md")).toContain(ANONRC_KEPT_BACKUP);
  });

  test("first-site.md repeats the tmux hint, the symlink rule and the number of kept copies", () => {
    const f = read("first-site.md");
    contains(f, TMUX_HINT);
    expect(f).toContain(SYMLINK_RULE);
    expect(f).toContain(`last ${KEEP_RELEASES} copies`);
  });

  test("first-site.md quotes the kept-keys note, and keys.md explains the slower first visit after a restore", () => {
    contains(read("first-site.md"), KEPT_KEYS_NOTE);
    expect(flat(read("keys.md"))).toContain("can take a few minutes to become reachable");
    expect(flat(read("keys.md"))).toContain("asks anon to fetch the record again");
    expect(KEPT_KEYS_NOTE).toContain("anyone-host refreshes the record while waiting");
    expect(KEPT_KEYS_NOTE).toContain("Re-using your existing address");
  });

  test("first-site.md quotes every fixed finding text publish can print", () => {
    const f = flat(read("first-site.md"));
    for (const [name, text] of Object.entries(FINDING_TEXT)) {
      if (!f.includes(text)) throw new Error(`first-site.md does not quote FINDING_TEXT.${name}: "${text}"`);
    }
  });

  test("install.md lists the supported releases and the minimum anon version", () => {
    const i = read("install.md");
    for (const c of SUPPORTED_CODENAMES) expect(i).toContain(c);
    expect(i).toContain("0.4.10.2");
  });

  test("install.md uses the release repository and the release key of this build", () => {
    const i = read("install.md");
    expect(i).toContain(`https://github.com/${REPO}/releases/latest/download/`);
    if (RELEASE_PUBLIC_KEY === RELEASE_PUBLIC_KEY_PLACEHOLDER) {
      expect(i).toContain(`'${RELEASE_PUBLIC_KEY_PLACEHOLDER}'`);
    } else {
      expect(i).toContain(RELEASE_PUBLIC_KEY);
      expect(i).toContain(publicKeySpkiBase64(RELEASE_PUBLIC_KEY));
    }
    // The same check install.sh runs.
    expect(sourceText()).toContain("openssl pkeyutl -verify -rawin -pubin -inkey");
    expect(i).toContain("openssl pkeyutl -verify -rawin -pubin -inkey anyone-host-release.pem -in SHA256SUMS -sigfile SHA256SUMS.sig");
    expect(i).toContain("--skip-signature-check");
  });

  test("every anyone-host command in the guides exists, and every command in --help has a guide", () => {
    const text = all();
    for (const m of text.matchAll(/sudo anyone-host ([a-z][a-z-]*)/g)) expect(Object.keys(COMMANDS)).toContain(m[1]!);
    for (const m of USAGE.matchAll(/^ {2}([a-z][a-z-]+) /gm)) expect(text).toContain(`sudo anyone-host ${m[1]}`);
  });

  test("every option given to anyone-host in the guides is one it accepts", () => {
    const flags = new Set([...USAGE.matchAll(/(--[a-z-]+)/g)].map((m) => m[1]!));
    for (const line of all().split("\n")) {
      const at = line.indexOf("sudo anyone-host ");
      if (at < 0) continue;
      const cmd = line.slice(at).split(/`|\s{2,}|\)|;|&&/)[0]!;
      for (const m of cmd.matchAll(/(--[a-z-]+)/g)) expect(flags).toContain(m[1]!);
    }
  });

  test('every message the troubleshooting guide quotes ("…" in a table or a bold bullet) is real output', () => {
    const src = sourceText();
    const t = read("troubleshooting.md");
    const quoted = [...t.matchAll(/^\| "([^"]+)"/gm), ...t.matchAll(/^\s*- \*\*"([^"]+)"\*\*/gm)].map((m) => m[1]!);
    expect(quoted.length).toBeGreaterThan(20);
    for (const q of quoted) if (!src.includes(q)) throw new Error(`troubleshooting.md quotes "${q}", which is not in apps/host/src or install.sh`);
  });

  test("troubleshooting.md explains the stale-descriptor refresh (E2E run 2)", () => {
    const t = flat(read("troubleshooting.md"));
    expect(t).toContain("## An old copy of the site's record");
    expect(t).toContain("HSFETCH");
    expect(t).toContain(PATHS.anonControlSocket);
    expect(t).toContain("after refreshing its descriptor");
  });

  test("troubleshooting.md explains the 226/NAMESPACE line of status", () => {
    expect(read("troubleshooting.md")).toContain("226/NAMESPACE");
    expect(sourceText()).toContain("226/NAMESPACE");
  });
});
