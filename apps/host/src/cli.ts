import { sanitizeLogLine } from "@anyone-tools/common";
import type { CliIO, Ctx } from "./context";
import { NetError } from "./net";
import { ExecError } from "./sys";
import { VERSION } from "./version";

export interface ParsedArgs {
  command: string | null;
  args: string[];
  force: boolean;
  yes: boolean;
  acceptTerms: boolean;
  server: string | null;
  template: string | null;
  help: boolean;
  version: boolean;
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export type Command = (ctx: Ctx, args: ParsedArgs) => Promise<number>;

const VALUE_FLAGS = new Set(["--server", "--template"]);

export function parseArgs(argv: string[]): ParsedArgs {
  const p: ParsedArgs = {
    command: null,
    args: [],
    force: false,
    yes: false,
    acceptTerms: false,
    server: null,
    template: null,
    help: false,
    version: false,
  };
  const positional = (a: string) => (p.command === null ? (p.command = a) : p.args.push(a));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      for (const rest of argv.slice(i + 1)) positional(rest);
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      positional(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : null;
    if (inline !== null && !VALUE_FLAGS.has(name)) throw new UsageError(`${sanitizeLogLine(name.slice(0, 50))} does not take a value`);
    switch (name) {
      case "--force":
        p.force = true;
        break;
      case "--yes":
      case "-y":
        p.yes = true;
        break;
      case "--accept-anyone-terms":
        p.acceptTerms = true;
        break;
      case "--help":
      case "-h":
        p.help = true;
        break;
      case "--version":
      case "-V":
        p.version = true;
        break;
      case "--server":
      case "--template": {
        // A following option is never taken as the value ("--server --yes"); "--server=-x" may be.
        const v = inline ?? (argv[i + 1]?.startsWith("-") ? undefined : argv[++i]);
        if (v === undefined || v === "") throw new UsageError(`${name} needs a value`);
        if (name === "--server") p.server = v;
        else p.template = v;
        break;
      }
      default:
        throw new UsageError(`unknown option: ${sanitizeLogLine(a.slice(0, 50))}`);
    }
  }
  return p;
}

/** y/yes is yes. With `yes` it answers itself; without a terminal it refuses rather than guess. */
export async function confirm(io: CliIO, question: string, opts: { yes: boolean; hint?: string }): Promise<boolean> {
  if (opts.yes) {
    io.out(`${question} yes (--yes)`);
    return true;
  }
  if (!io.interactive) {
    throw new UsageError(`"${question.trim()}" needs an answer: run this in a terminal, or ${opts.hint ?? "pass --yes"}`);
  }
  const answer = await io.prompt(`${question} [y/N] `);
  return /^\s*y(es)?\s*$/i.test(answer ?? "");
}

/** True only when the typed answer is exactly `words`. Always false without a terminal. */
export async function confirmTyped(io: CliIO, question: string, words: string): Promise<boolean> {
  if (!io.interactive) return false;
  return ((await io.prompt(question)) ?? "").trim() === words;
}

export const USAGE = `anyone-host ${VERSION}: host a static website on the Anyone network as a .anyone site.

Usage: sudo anyone-host <command> [options]

Commands:
  setup                  Install anon and nginx, create your .anyone site, start the watchdog
  status                 Is the site up? Its name, the last watchdog check, anon and nginx
  publish <folder>       Check a folder for risky content, then put it online
  name <name.anyone>     How to point a UNS name at your site; then wait until it is live
  backup-keys <file>     Save your site's keys (they ARE your address) to a tar file
  alerts on|off|test     Phone alerts through ntfy when the site stays down
  update                 Check GitHub for a new version and install it after you confirm
  uninstall              Remove anyone-host's settings and site files (keys only after two confirmations)

Options:
  --force                publish: publish despite warnings. backup-keys: overwrite the file
  --yes, -y              Answer yes for you (setup, alerts on, update, uninstall's first question)
  --accept-anyone-terms  setup: accept the Anyone terms (https://www.anyone.io/terms) without a prompt
  --server URL           alerts on: your own ntfy server (https://... or http://<address>.anyone)
  --template NAME        setup: personal, blog or links
  --help, -h             Show this help
  --version, -V          Show the version

Guides: docs/host/ in the anyone-tools repository.`;

/**
 * One line for the owner. anyone-host's own errors (SourceChangedError, AnonrcError,
 * PackagesError, DetectError, UpdateError, AlertError, StateError, ...) are already written for
 * the owner and keep their message; low-level failures get a plain explanation.
 */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (e instanceof ExecError) {
    return e.timedOut ? `${e.message}. It may still be running; wait a few minutes before trying again.` : e.message;
  }
  if (e instanceof NetError) return `network problem: ${e.message}. Check this server's internet connection and try again.`;
  const { code, path } = e as { code?: unknown; path?: unknown };
  if (typeof code === "string" && e.name === "Error") {
    const where = typeof path === "string" ? path : "a file";
    if (code === "EBUSY") return "another anyone-host command is running; try again in a moment";
    if (code === "ELOOP") return `refusing to use ${where}: it is a symbolic link`;
    if (code === "EXDEV") return `${where} changed while anyone-host was using it (a folder was replaced by a link); nothing was changed, try again`;
    if (code === "EFBIG") return `${where} is too large`;
  }
  return e.message;
}

/** Parses, routes, and turns errors into exit codes: 2 for usage errors, 1 for everything else. */
export async function runCli(argv: string[], ctx: Ctx, commands: Record<string, Command>): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    ctx.io.err(`error: ${(e as Error).message}`);
    ctx.io.err('Run "anyone-host --help" for usage.');
    return 2;
  }
  if (args.version) {
    ctx.io.out(`anyone-host ${VERSION}`);
    return 0;
  }
  if (args.help || args.command === null) {
    ctx.io.out(USAGE);
    return args.help ? 0 : 2;
  }
  const command = Object.hasOwn(commands, args.command) ? commands[args.command] : undefined;
  if (!command) {
    ctx.io.err(`error: unknown command "${args.command.slice(0, 50)}". Run "anyone-host --help" for the list.`);
    return 2;
  }
  try {
    return await command(ctx, args);
  } catch (e) {
    ctx.io.err(`error: ${describeError(e)}`);
    return e instanceof UsageError ? 2 : 1;
  }
}
