# Anyone Tools

Community tools for `.anyone` sites on the [Anyone network](https://anyone.io).
Not an official Anyone project.

## What's here

| Folder | What it is | Guides |
|---|---|---|
| `apps/status` | **Status page.** Checks every registered `.anyone` site through a local anon client and builds a static uptime page. | [`docs/status`](docs/status) |
| `apps/host` | **anyone-host.** One command puts a static site on the network as a `.anyone` site on a Linux server: sets up anon (client only) and nginx, backs up site keys, and checks files before publishing. | [`docs/host`](docs/host/README.md) |
| `packages/hosts-list` | Fetches and verifies the signed `anyone-dns` hosts list (`/tld/anyone`). Shared by both apps. | |
| `packages/common` | Small shared helpers. | |

Issues found in Anyone's own software while building these, with repro steps and suggested fixes:
[`docs/anyone-upstream-issues.md`](docs/anyone-upstream-issues.md).

## Quick start

Needs [Bun](https://bun.sh) 1.3.12.

```bash
bun install
bun test
bun run typecheck
```

To run the status checker against the real network, see
[`docs/status/run-locally.md`](docs/status/run-locally.md).

## Questions

Open an issue on this repo, or find me (SurfNinja786) on the Anyone Discord.

## License

MIT. See [LICENSE](LICENSE).
