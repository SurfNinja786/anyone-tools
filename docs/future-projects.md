# Future projects

Ideas to build after Part 1 (status page) and Part 2 (anyone-host) are released. Noted Dec 2 2026. None of these are designed yet: each one gets its own brainstorm → spec → plan when its turn comes.

## Order of work (agreed Dec 2 2026)

1. **Upstream fixes as pull requests to Anyone's repos**, alongside the first release. See `docs/anyone-upstream-issues.md`. Start with these:
   - npm client: bundle anon 0.4.10.2 or later, so it can open `.anyone` sites.
   - npm CLI: default to ORPort 0 (client only).
   - `install.sh`: add a client-only mode.
2. **Ask the team for their wish list** in the Discord update.
3. **Desktop access:** a browser extension or small desktop app that opens `.anyone` links in normal Chrome or Firefox. Phones are covered by AnyoneVPN (Android) and Anyone's own browser (iOS), but the desktop app looks abandoned.

Later candidates:
- **anyone-host for apps:** run a Docker or Node app on `.anyone`, not only static files.
- **Starter sites with low legal risk:** private pastebin, community forum, secure tip line.
- **Relay-operator tools:** check what the team's existing dashboard is missing first.

## 1. .anyone site directory (the main one)

A browsable list of `.anyone` sites with a short description and category for each, so people can find what exists on the network.

- **Seed:** the signed `anyone-dns` hosts list (`/tld/anyone`), which already names every registered site. Reuse `packages/hosts-list`.
- **Uptime:** reuse the status page's checker to show which sites are up, and hide dead ones.
- **Listings:** site owners submit or claim their listing. Proof of ownership could be a file on their site (e.g. `/.well-known/anyone-directory.txt`) or a UNS record.
- **Moderation:** needed from day one. Decide what's allowed, how to report a listing, and who reviews. Never host anyone else's content, only link to it.
- **Hosting:** published both as a `.anyone` site (with anyone-host) and on the public web.
- **Scale:** today there are about 11 names and 4 real sites. Start simple. If the list grows into the millions, split checks across several checker servers and ask Anyone to page the hosts list.

## 2. .anyone search engine

Full-text search across `.anyone` sites, built on top of the directory.

- **Crawl:** start from the hosts list and the directory. Unlike Tor, every registered name is already known, so there's no guessing.
- **Content risk:** hidden services can host illegal material. Index only text from sites in the directory that passed moderation, respect `robots.txt`, and never store images or files.
- **When:** only worth building once there are enough sites to search. A directory covers the first few hundred sites.

## What happens at millions of sites

The question that started the directory and search ideas: what happens when the network has millions of sites? These notes are from the Dec 2 2026 discussion.

- **anyone-host has no limit.** Each owner runs their own server, so nothing central gets overloaded.
- **The status page is fine up to thousands of sites.** Today it checks every site through one anon client on one server. At millions it needs:
  - several checker servers, each taking a share of the list;
  - fewer checks per site, for example hourly instead of every few minutes;
  - a database instead of static pages.
- **Anyone's name list has to change too.** `/tld/anyone` is downloaded as one file. At millions of names it needs paging, or a "changes since" download. That's Anyone's side, and worth raising with their team when the time comes.
- **The directory and search engine are the answer for people.** Nobody can browse a million-line list, so at that scale people find sites through categories (the directory) and through search.
  - Crawling a million hidden services takes many crawler servers working in parallel. Each fetch through the network takes seconds.
  - The search index needs a real search backend: Postgres full-text search at first, a dedicated engine later.
- **Sites without a registered name** can't be found at all, because the network keeps unregistered addresses private by design. The directory can only list sites whose owners register a name or submit the site.
- **Don't build for millions now.** There are 4 real sites today. Design each piece so it can be split across more servers later, and build it simple.

## 3. Raspberry Pi "site in a box" image

A ready-made SD card image for a Raspberry Pi. Flash it, plug it in, and it boots into anyone-host setup, with a site on the network a few minutes later.

- **Builds on:** anyone-host's arm64 build (not yet tested on a real Pi; see the plan's Task 34 notes).
- **Why:** removes the VPS and SSH step entirely. It's the easiest way for a non-technical person to host a `.anyone` site from home, without paying for a server.
- **Needs:** a first-boot setup flow (a local web page or a USB file), automatic updates, and a clear way to back up the site keys.
