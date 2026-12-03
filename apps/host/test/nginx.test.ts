import { describe, expect, test } from "bun:test";
import { PATHS } from "../src/paths";
import {
  choosePort,
  DEFAULT_PORT,
  defaultSiteEnabled,
  installNginxSite,
  NginxError,
  nginxSiteConfig,
  removeNginxSite,
  undoNginx,
} from "../src/system/nginx";
import { existingSitePort, foreignNginxSite } from "../src/system/nginx";
import { FakeSys } from "./helpers/fake-sys";

describe("nginxSiteConfig", () => {
  const conf = nginxSiteConfig(8091);
  test("listens on 127.0.0.1 only, exactly once", () => {
    expect(conf).toContain("listen 127.0.0.1:8091;");
    expect(conf.match(/^\s*listen\s/gm)?.length).toBe(1);
    expect(conf).not.toMatch(/listen\s+(\[::\]|0\.0\.0\.0|80\b)/);
  });
  test("privacy settings", () => {
    expect(conf).toContain("server_tokens off;");
    expect(conf).toContain("access_log off;");
    // Final review M5: request errors (which name the path a visitor asked for) are not logged; crit and worse still are.
    expect(conf).toContain("error_log /var/log/nginx/error.log crit;");
    expect(conf).toContain("log_not_found off;");
    expect(conf).toContain('add_header Referrer-Policy "no-referrer" always;');
    expect(conf).toContain('add_header X-Content-Type-Options "nosniff" always;');
  });
  test("directory redirects are relative, so they never reveal the local port (/blog -> /blog/, not http://host:8091/blog/)", () => {
    expect(conf).toContain("absolute_redirect off;");
    // Inside the server block, before the locations (nginx 1.11.8 and later know it).
    expect(conf.indexOf("absolute_redirect off;")).toBeGreaterThan(conf.indexOf("server {"));
    expect(conf.indexOf("absolute_redirect off;")).toBeLessThan(conf.indexOf("location"));
  });
  test("dotfiles are a plain 404 and the root is the current release", () => {
    expect(conf).toContain("location ~ /\\. { return 404; }");
    expect(conf).toContain(`root ${PATHS.currentLink};`);
  });
});

describe("nginxSiteConfig port check", () => {
  test("only an integer port in 1024-65535", () => {
    for (const bad of [0, 80, 1023, 65536, 8091.5, Number.NaN, -1]) expect(() => nginxSiteConfig(bad)).toThrow(NginxError);
    expect(nginxSiteConfig(1024)).toContain("listen 127.0.0.1:1024;");
    expect(nginxSiteConfig(65535)).toContain("listen 127.0.0.1:65535;");
  });
});

describe("choosePort", () => {
  const taken = (ports: number[]) => async (p: number) => ports.includes(p);
  test("keeps the port already in state", async () => {
    expect(await choosePort(8095, taken([8095]))).toBe(8095);
  });
  test("starts at 8091 and skips ports in use", async () => {
    expect(DEFAULT_PORT).toBe(8091);
    expect(await choosePort(null, taken([]))).toBe(8091);
    expect(await choosePort(null, taken([8091, 8092]))).toBe(8093);
  });
  test("gives up after 100 ports", async () => {
    await expect(choosePort(null, async () => true)).rejects.toThrow(NginxError);
  });
});

function nginxSys(opts: { testCode?: number; stockDefault?: boolean } = {}) {
  const sys = new FakeSys().seedDir("/etc/nginx/sites-available").seedDir("/etc/nginx/sites-enabled");
  if (opts.stockDefault ?? true) {
    sys.seedFile(PATHS.nginxDefaultAvailable, "server { listen 80 default_server; }\n");
    sys.seedLink(PATHS.nginxDefaultEnabled, PATHS.nginxDefaultAvailable);
  }
  sys.onExec((cmd, args) => (cmd === "nginx" && args[0] === "-t" ? { code: opts.testCode ?? 0, stdout: "", stderr: "nginx: test failed" } : undefined));
  return sys;
}

describe("defaultSiteEnabled", () => {
  test("true for the stock absolute or relative link, false otherwise", async () => {
    expect(await defaultSiteEnabled(nginxSys())).toBe(true);
    const rel = nginxSys({ stockDefault: false }).seedLink(PATHS.nginxDefaultEnabled, "../sites-available/default");
    expect(await defaultSiteEnabled(rel)).toBe(true);
    const file = nginxSys({ stockDefault: false }).seedFile(PATHS.nginxDefaultEnabled, "custom");
    expect(await defaultSiteEnabled(file)).toBe(false);
    expect(await defaultSiteEnabled(nginxSys({ stockDefault: false }))).toBe(false);
  });
});

describe("installNginxSite", () => {
  test("writes and enables the site, disables the default, tests, enables and reloads nginx", async () => {
    const sys = nginxSys();
    const undo = await installNginxSite(sys, 8091, { disableDefault: true });
    expect(sys.text(PATHS.nginxSiteAvailable)).toBe(nginxSiteConfig(8091));
    expect(await sys.readlink(PATHS.nginxSiteEnabled)).toBe(PATHS.nginxSiteAvailable);
    expect(await sys.exists(PATHS.nginxDefaultEnabled)).toBe(false);
    expect((await sys.stat(PATHS.releasesDir))?.mode).toBe(0o755);
    expect(sys.commands()).toEqual(["nginx -t", "systemctl enable nginx", "systemctl reload-or-restart nginx"]);
    expect(undo).toEqual({ previousConfig: null, createdLink: true, disabledDefault: true });
  });

  test("keeps the default site when not asked to disable it", async () => {
    const sys = nginxSys();
    expect((await installNginxSite(sys, 8091, { disableDefault: false })).disabledDefault).toBe(false);
    expect(await sys.exists(PATHS.nginxDefaultEnabled)).toBe(true);
  });

  test("a failing nginx -t undoes everything and throws", async () => {
    const sys = nginxSys({ testCode: 1 });
    await expect(installNginxSite(sys, 8091, { disableDefault: true })).rejects.toThrow(/nginx rejected/);
    expect(await sys.exists(PATHS.nginxSiteAvailable)).toBe(false);
    expect(await sys.exists(PATHS.nginxSiteEnabled)).toBe(false);
    expect(await sys.readlink(PATHS.nginxDefaultEnabled)).toBe(PATHS.nginxDefaultAvailable);
  });

  test("refuses a sites-enabled/anyone-site that is not our link, and writes nothing", async () => {
    for (const seed of [
      (sys: ReturnType<typeof nginxSys>) => sys.seedFile(PATHS.nginxSiteEnabled, "server { listen 80; }\n"),
      (sys: ReturnType<typeof nginxSys>) => sys.seedLink(PATHS.nginxSiteEnabled, "/etc/nginx/sites-available/other"),
    ]) {
      const sys = seed(nginxSys());
      const before = sys.paths();
      await expect(installNginxSite(sys, 8091, { disableDefault: true })).rejects.toThrow(
        /sites-enabled\/anyone-site.*not anyone-host's link/,
      );
      expect(sys.paths()).toEqual(before);
      expect(sys.commands()).toEqual([]);
    }
  });

  test("accepts our link, absolute or relative, and leaves it alone", async () => {
    const sys = nginxSys().seedLink(PATHS.nginxSiteEnabled, "../sites-available/anyone-site");
    expect((await installNginxSite(sys, 8091, { disableDefault: false })).createdLink).toBe(false);
    expect(await sys.readlink(PATHS.nginxSiteEnabled)).toBe("../sites-available/anyone-site");
  });

  test("on a re-run, undo restores the previous config instead of deleting it", async () => {
    const sys = nginxSys();
    await installNginxSite(sys, 8091, { disableDefault: false });
    const undo = await installNginxSite(sys, 8092, { disableDefault: false });
    expect(undo).toEqual({ previousConfig: nginxSiteConfig(8091), createdLink: false, disabledDefault: false });
    await undoNginx(sys, undo);
    expect(sys.text(PATHS.nginxSiteAvailable)).toBe(nginxSiteConfig(8091));
    expect(await sys.exists(PATHS.nginxSiteEnabled)).toBe(true);
  });
});

describe("removeNginxSite", () => {
  test("removes our files, restores the default site when asked, reloads", async () => {
    const sys = nginxSys();
    await installNginxSite(sys, 8091, { disableDefault: true });
    await removeNginxSite(sys, { restoreDefault: true });
    expect(await sys.exists(PATHS.nginxSiteAvailable)).toBe(false);
    expect(await sys.exists(PATHS.nginxSiteEnabled)).toBe(false);
    expect(await sys.readlink(PATHS.nginxDefaultEnabled)).toBe(PATHS.nginxDefaultAvailable);
    expect(sys.commands().slice(-2)).toEqual(["nginx -t", "systemctl reload-or-restart nginx"]);
  });
});

describe("whose site is it (Phase 5b review)", () => {
  test("ours, absent, or foreign; the port of our existing site", async () => {
    const sys = new FakeSys();
    expect(await foreignNginxSite(sys)).toBeNull();
    expect(await existingSitePort(sys)).toBeNull();
    sys.seedFile(PATHS.nginxSiteAvailable, nginxSiteConfig(8093)).seedLink(PATHS.nginxSiteEnabled, "../sites-available/anyone-site");
    expect(await foreignNginxSite(sys)).toBeNull();
    expect(await existingSitePort(sys)).toBe(8093);
    sys.seedFile(PATHS.nginxSiteAvailable, "server { listen 8093; }\n");
    expect(await foreignNginxSite(sys)).toContain("not written by anyone-host");
    expect(await existingSitePort(sys)).toBeNull();
    sys.seedFile(PATHS.nginxSiteAvailable, nginxSiteConfig(8093));
    sys.nodes.delete(PATHS.nginxSiteEnabled);
    sys.seedLink(PATHS.nginxSiteEnabled, "/etc/nginx/other");
    expect(await foreignNginxSite(sys)).toContain("/etc/nginx/other");
  });

  test("installNginxSite calls beforeDisableDefault right before removing the default link", async () => {
    const sys = new FakeSys().seedFile(PATHS.nginxDefaultAvailable, "x").seedLink(PATHS.nginxDefaultEnabled, PATHS.nginxDefaultAvailable);
    let linkThen = null as boolean | null;
    await installNginxSite(sys, 8091, { disableDefault: true, beforeDisableDefault: async () => void (linkThen = await sys.exists(PATHS.nginxDefaultEnabled)) });
    expect(linkThen).toBe(true);
    expect(await sys.exists(PATHS.nginxDefaultEnabled)).toBe(false);
  });
});

test("installNginxSite refuses a sites-available/anyone-site it did not write, before any change", async () => {
  const sys = new FakeSys().seedFile(PATHS.nginxSiteAvailable, "server { listen 80; root /home/me/www; }\n");
  const before = sys.paths();
  await expect(installNginxSite(sys, 8091, { disableDefault: false })).rejects.toThrow(
    new RegExp(`${PATHS.nginxSiteAvailable} was not written by anyone-host`),
  );
  expect(sys.text(PATHS.nginxSiteAvailable)).toBe("server { listen 80; root /home/me/www; }\n");
  expect(sys.paths()).toEqual(before);
  expect(sys.calls).toEqual([]);
});
