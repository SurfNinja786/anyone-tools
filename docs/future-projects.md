# Future projects

Ideas to build after Part 1 (status page) and Part 2 (anyone-host) are released. Noted Dec 2 2026. None of these are designed yet: each one gets its own brainstorm → spec → plan when its turn comes.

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

## 3. Raspberry Pi "site in a box" image

A ready-made SD card image for a Raspberry Pi. Flash it, plug it in, and it boots into anyone-host setup, with a site on the network a few minutes later.

- **Builds on:** anyone-host's arm64 build (not yet tested on a real Pi; see the plan's Task 34 notes).
- **Why:** removes the VPS and SSH step entirely. It's the easiest way for a non-technical person to host a `.anyone` site from home, without paying for a server.
- **Needs:** a first-boot setup flow (a local web page or a USB file), automatic updates, and a clear way to back up the site keys.
