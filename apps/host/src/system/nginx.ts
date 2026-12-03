import { PATHS } from "../paths";
import { ExecError, readTextIfExists, run, type Sys, writeFileAtomic } from "../sys";
import { TIMEOUTS } from "./timeouts";

export const DEFAULT_PORT = 8091;
const PORT_SCAN = 100;

export class NginxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NginxError";
  }
}

/**
 * The one server block. It listens on 127.0.0.1 only: anon is the only client. No access log, and
 * the error log only at crit: hidden-service visitors all arrive from 127.0.0.1, but request paths
 * and times are still not kept.
 */
export function nginxSiteConfig(port: number): string {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new NginxError(`the site port must be a whole number from 1024 to 65535, not ${port}`);
  }
  return `# Managed by anyone-host. Serves your .anyone site to anon on this machine only.
server {
    listen 127.0.0.1:${port};
    server_name _;
    root ${PATHS.currentLink};
    index index.html;

    server_tokens off;
    access_log off;
    # Only critical errors for this site: ordinary request errors would record the paths visitors ask for.
    error_log /var/log/nginx/error.log crit;
    log_not_found off;
    # A request for a folder without its slash (/blog) is redirected to /blog/ with a relative
    # Location, not http://<host>:<port>/blog/, which would show visitors this local port.
    absolute_redirect off;

    add_header Referrer-Policy "no-referrer" always;
    add_header X-Content-Type-Options "nosniff" always;

    # Never serve dotfiles (.git, .env, editor backups). A plain 404 doesn't reveal they exist.
    location ~ /\\. { return 404; }

    location / { try_files $uri $uri/ =404; }
}
`;
}

/** The port in state (it is ours), else the first free port from 8091. */
export async function choosePort(statePort: number | null, inUse: (port: number) => Promise<boolean>): Promise<number> {
  if (statePort !== null) return statePort;
  for (let p = DEFAULT_PORT; p < DEFAULT_PORT + PORT_SCAN; p++) {
    if (!(await inUse(p))) return p;
  }
  throw new NginxError(`no free port between ${DEFAULT_PORT} and ${DEFAULT_PORT + PORT_SCAN - 1} on 127.0.0.1`);
}

/** True when sites-enabled/default is the stock link to sites-available/default. */
export async function defaultSiteEnabled(sys: Sys): Promise<boolean> {
  if ((await sys.stat(PATHS.nginxDefaultEnabled))?.type !== "symlink") return false;
  const target = await sys.readlink(PATHS.nginxDefaultEnabled);
  return target === PATHS.nginxDefaultAvailable || target === "../sites-available/default";
}

export interface NginxUndo {
  /** Our config before this run (null: there was none). */
  previousConfig: string | null;
  createdLink: boolean;
  disabledDefault: boolean;
}

async function testAndReload(sys: Sys): Promise<void> {
  try {
    await run(sys, "nginx", ["-t"], { timeoutMs: TIMEOUTS.nginxTest });
  } catch (e) {
    throw new NginxError(`nginx rejected the config: ${e instanceof ExecError ? e.message : String(e)}`);
  }
  await run(sys, "systemctl", ["reload-or-restart", "nginx"], { timeoutMs: TIMEOUTS.nginxReload });
}

/** True when sites-enabled/anyone-site is missing; throws unless it is our link. */
async function siteLinkMissing(sys: Sys): Promise<boolean> {
  const st = await sys.stat(PATHS.nginxSiteEnabled);
  if (!st) return true;
  const target = st.type === "symlink" ? await sys.readlink(PATHS.nginxSiteEnabled) : null;
  if (target === PATHS.nginxSiteAvailable || target === "../sites-available/anyone-site") return false;
  throw new NginxError(
    `${PATHS.nginxSiteEnabled} exists but is not anyone-host's link to ${PATHS.nginxSiteAvailable}` +
      `${target === null ? "" : ` (it points to ${target})`}. Move it out of the way, then run setup again.`,
  );
}

const MANAGED = "# Managed by anyone-host.";
const OUR_LINKS = [PATHS.nginxSiteAvailable, "../sites-available/anyone-site"];

/**
 * Null when the site files are anyone-host's or absent; otherwise why they are not ours (a config
 * without our header, or a sites-enabled entry that is not our link). Uninstall never deletes them then.
 */
export async function foreignNginxSite(sys: Sys): Promise<string | null> {
  const text = await readTextIfExists(sys, PATHS.nginxSiteAvailable);
  if (text !== null && !text.startsWith(MANAGED)) return `${PATHS.nginxSiteAvailable} was not written by anyone-host`;
  const st = await sys.stat(PATHS.nginxSiteEnabled);
  if (!st) return null;
  const target = st.type === "symlink" ? await sys.readlink(PATHS.nginxSiteEnabled) : null;
  if (target !== null && OUR_LINKS.includes(target)) return null;
  return `${PATHS.nginxSiteEnabled} is not anyone-host's link${target === null ? "" : ` (it points to ${target})`}`;
}

/** The port of anyone-host's existing nginx site (an interrupted setup's), or null. */
export async function existingSitePort(sys: Sys): Promise<number | null> {
  const text = await readTextIfExists(sys, PATHS.nginxSiteAvailable);
  if (text === null || !text.startsWith(MANAGED)) return null;
  const m = /^\s*listen 127\.0\.0\.1:(\d{4,5});/m.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * `beforeDisableDefault` runs right before the stock default site's link is removed, so the caller
 * can record that first (a run killed right after the removal still knows to restore it).
 */
export async function installNginxSite(
  sys: Sys,
  port: number,
  opts: { disableDefault: boolean; beforeDisableDefault?: () => Promise<void> },
): Promise<NginxUndo> {
  const config = nginxSiteConfig(port); // checks the port before anything is touched
  const existing = await readTextIfExists(sys, PATHS.nginxSiteAvailable);
  if (existing !== null && !existing.startsWith(MANAGED)) {
    throw new NginxError(`${PATHS.nginxSiteAvailable} was not written by anyone-host. Move it out of the way, then run setup again.`);
  }
  const linkMissing = await siteLinkMissing(sys);
  const undo: NginxUndo = {
    previousConfig: existing,
    createdLink: false,
    disabledDefault: false,
  };
  try {
    await sys.mkdir("/etc/nginx/sites-available", 0o755);
    await sys.mkdir("/etc/nginx/sites-enabled", 0o755);
    await writeFileAtomic(sys, PATHS.nginxSiteAvailable, config, 0o644);
    if (linkMissing) {
      await sys.symlink(PATHS.nginxSiteAvailable, PATHS.nginxSiteEnabled);
      undo.createdLink = true;
    }
    if (opts.disableDefault && (await defaultSiteEnabled(sys))) {
      await opts.beforeDisableDefault?.();
      await sys.rm(PATHS.nginxDefaultEnabled);
      undo.disabledDefault = true;
    }
    await sys.mkdir(PATHS.webRoot, 0o755);
    await sys.mkdir(PATHS.releasesDir, 0o755);
    try {
      await run(sys, "nginx", ["-t"], { timeoutMs: TIMEOUTS.nginxTest });
    } catch (e) {
      throw new NginxError(`nginx rejected the config: ${e instanceof ExecError ? e.message : String(e)}`);
    }
    await run(sys, "systemctl", ["enable", "nginx"], { timeoutMs: TIMEOUTS.systemctlChange });
    await run(sys, "systemctl", ["reload-or-restart", "nginx"], { timeoutMs: TIMEOUTS.nginxReload });
    return undo;
  } catch (e) {
    await undoFiles(sys, undo).catch(() => {}); // keep the original error
    throw e;
  }
}

async function undoFiles(sys: Sys, undo: NginxUndo): Promise<void> {
  if (undo.previousConfig === null) await sys.rm(PATHS.nginxSiteAvailable);
  else await writeFileAtomic(sys, PATHS.nginxSiteAvailable, undo.previousConfig, 0o644);
  if (undo.createdLink) await sys.rm(PATHS.nginxSiteEnabled);
  if (undo.disabledDefault && !(await sys.exists(PATHS.nginxDefaultEnabled))) {
    await sys.symlink(PATHS.nginxDefaultAvailable, PATHS.nginxDefaultEnabled);
  }
}

/** Setup rollback: put files back as they were, then reload nginx if its config is valid. */
export async function undoNginx(sys: Sys, undo: NginxUndo): Promise<void> {
  await undoFiles(sys, undo);
  await testAndReload(sys).catch(() => {});
}

/** Uninstall: remove our site; turn the stock default site back on if setup turned it off. */
export async function removeNginxSite(sys: Sys, opts: { restoreDefault: boolean }): Promise<void> {
  await sys.rm(PATHS.nginxSiteEnabled);
  await sys.rm(PATHS.nginxSiteAvailable);
  if (opts.restoreDefault && (await sys.exists(PATHS.nginxDefaultAvailable)) && !(await sys.exists(PATHS.nginxDefaultEnabled))) {
    await sys.symlink(PATHS.nginxDefaultAvailable, PATHS.nginxDefaultEnabled);
  }
  await testAndReload(sys);
}
