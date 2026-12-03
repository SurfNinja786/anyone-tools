# anyone-host guides

anyone-host puts a simple website on the Anyone network as a `.anyone` site, and keeps it running.
It is one program you install on a Linux server (or a computer at home). It sets up two other
programs for you:

- **anon**, Anyone's network software. anyone-host sets it up as a *client* only: your machine
  uses the Anyone network but never carries other people's traffic.
- **nginx**, a small web server that hands your pages to anon. It only answers on this machine,
  never on the internet.

Read these in order the first time:

1. [Install anyone-host](install.md)
2. [Put your first site online](first-site.md)
3. [Back up your site keys](keys.md) (do this on day one)
4. [Give your site a short name](naming.md)

### Values to check the installer with

[Install anyone-host](install.md#check-the-installer-yourself-recommended) shows how to use these to
check that your copy of install.sh is the real one:

    Installer SHA-256: (filled in at first release)
    Release key fingerprint: (filled in at first release)

<!-- Release-time step: copy both values from the output of
     bun apps/host/scripts/sign-release.ts --key <file>, and update them whenever install.sh or
     the release key changes. -->

When you need them:

- [Phone alerts when the site is down](alerts.md)
- [Something is wrong](troubleshooting.md)
- [Remove anyone-host](uninstall.md)
- [What anyone-host hides, and what it does not](privacy.md)

## The commands, in one place

Every command needs administrator rights, so each one starts with `sudo`.

| Command | What it does |
|---|---|
| `sudo anyone-host setup` | Installs everything and puts your site online. Safe to run again. |
| `sudo anyone-host status` | Is the site up? Its name, the last watchdog check, anon and nginx. |
| `sudo anyone-host publish <folder>` | Checks a folder for risky content, then puts it online. |
| `sudo anyone-host name <name.anyone>` | Shows how to point a short name at your site, then waits until it works. |
| `sudo anyone-host backup-keys <file>` | Saves your site's keys. The keys *are* your address. |
| `sudo anyone-host alerts on`, `off`, `test` | Phone alerts through ntfy when the site stays down. |
| `sudo anyone-host update` | Checks for a new version and installs it after you say yes. |
| `sudo anyone-host uninstall` | Removes anyone-host's settings and site files. |

`anyone-host --help` lists the same, and `anyone-host --version` prints the version.
