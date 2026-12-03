# Install anyone-host

## What you need

- A Linux machine running one of these:

  | System | Version | Its codename |
  |---|---|---|
  | Ubuntu | 20.04, 22.04 or 24.04 | `focal`, `jammy`, `noble` |
  | Debian | 11 or 12 | `bullseye`, `bookworm` |

  This can be a rented server (a "VPS") or a computer at home, such as a Raspberry Pi with a
  64-bit system. To see what you have, run `cat /etc/os-release`.
- An **amd64** (normal PC or server) or **arm64** (Raspberry Pi 4/5, ARM servers) processor.
- A way to type commands on it as the administrator (`root`, or a user that can use `sudo`).

Why only these: `.anyone` addresses need anon version **0.4.10.2** or newer, and Anyone publishes
that version only for the five releases above. Debian 13 and Ubuntu 25.04 or newer are not
supported yet. On any other system anyone-host says so and stops before it changes anything.

## How the download is protected

Every release comes with three things besides the program:

- `SHA256SUMS`, a list of fingerprints (SHA-256 checksums), one per file. If a download is
  damaged, or someone swapped it, its fingerprint no longer matches.
- `SHA256SUMS.sig`, a signature over that list, made with the anyone-host release key. The
  private half of that key never leaves the maintainer's offline storage. A copy of the
  fingerprint list that someone changed (to match a swapped program) no longer matches the
  signature.
- `install.sh`, the install script.

Both checks happen below, whichever way you install. Together they stop a damaged download, and a
program or fingerprint list that someone swapped on the way to you. They cannot protect you from
everything: install.sh carries the release key it checks with, and it comes from the same release
page as the program. Someone who took over that page could change install.sh too, and put in a
key of their own. To rule that out, check the installer itself first (below).

The anyone-host release key:

    Ed25519 public key (hex): UNSET
    The same key for openssl: 'UNSET'

<!-- At the first release, replace both UNSET values above with the real key (sign-release.ts
     --generate prints the hex; publicKeySpkiBase64 in apps/host/src/release.ts gives the second
     form). apps/host/test/docs.test.ts fails until this file matches RELEASE_PUBLIC_KEY. -->

## Check the installer yourself (recommended)

This takes two minutes and shows that your install.sh is the one the maintainer published, by
comparing it with values in the [anyone-host README](README.md), which lives in the project's code
and not on the release page.

1. Download install.sh instead of piping it straight into `sh`:

       curl -fsSLO https://github.com/OWNER/anyone-tools/releases/latest/download/install.sh

2. Work out its SHA-256 and compare it with the "Installer SHA-256" in the README. They must be
   exactly the same:

       sha256sum install.sh

3. Check the release key written inside it. This prints the key's fingerprint:

       sed -n 's/^RELEASE_KEY_SPKI="\(.*\)"$/\1/p' install.sh | openssl base64 -d -A | tail -c 32 | sha256sum

   It must match the "Release key fingerprint" in the README. install.sh prints the same value
   when it runs, as `Release key fingerprint:`, right after `The release signature is valid.`

4. Then run it:

       sudo sh install.sh

If either value does not match, do not run anything, and report it on the project's issue page.

## Option 1: the install script

Log in to your server and paste:

    curl -fsSL https://github.com/OWNER/anyone-tools/releases/latest/download/install.sh | sudo sh

The script is short, and you can read it first:

    curl -fsSL https://github.com/OWNER/anyone-tools/releases/latest/download/install.sh | less

It does exactly this, and changes nothing else:

1. Finds out your processor type, so it downloads the right program.
2. Downloads the program, `SHA256SUMS` and `SHA256SUMS.sig`.
3. Checks the signature with `openssl`, using the release key written inside the script.
4. Checks the program's fingerprint against `SHA256SUMS`.
5. Copies it to `/usr/local/bin/anyone-host`.

If any check fails, it stops and installs nothing.

### On Ubuntu 20.04 and Debian 11

The signature check needs **OpenSSL 3**. Ubuntu 22.04 and 24.04 and Debian 12 have it. Ubuntu
20.04 and Debian 11 have OpenSSL 1.1.1, which cannot check this kind of signature, so the script
stops and prints the manual check from Option 2. You then have two choices:

- **Better:** check the signature on another machine that has OpenSSL 3 (your own laptop with a
  recent Linux, for example), as in Option 2, step 3. Then run the script with
  `--skip-signature-check` on the server and compare the fingerprint (step 4 of Option 2).
- **Simpler:** skip the signature check and rely on the fingerprint alone:

      curl -fsSL https://github.com/OWNER/anyone-tools/releases/latest/download/install.sh | sudo sh -s -- --skip-signature-check

  The fingerprint still catches a damaged download. What it cannot catch is someone who changed
  both the program and the fingerprint list on the download server. The script prints a warning
  when you skip the signature.

## Option 2: by hand

1. Find out your processor type:

       uname -m

   `x86_64` means **amd64**. `aarch64` means **arm64**.

2. Download the program, the fingerprint list and its signature (replace `amd64` with `arm64` if
   needed):

       curl -fLO https://github.com/OWNER/anyone-tools/releases/latest/download/anyone-host-linux-amd64
       curl -fLO https://github.com/OWNER/anyone-tools/releases/latest/download/SHA256SUMS
       curl -fLO https://github.com/OWNER/anyone-tools/releases/latest/download/SHA256SUMS.sig

3. Check the signature (needs OpenSSL 3; see above). The first command writes the release key
   into a file, the second checks the signature with it:

       printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' 'UNSET' > anyone-host-release.pem
       openssl pkeyutl -verify -rawin -pubin -inkey anyone-host-release.pem -in SHA256SUMS -sigfile SHA256SUMS.sig

   You must see `Signature Verified Successfully`. If you see `Signature Verification Failure`,
   delete the files and stop.

4. Check the program's fingerprint:

       sha256sum -c SHA256SUMS --ignore-missing

   You must see `anyone-host-linux-amd64: OK`. If you see `FAILED`, delete the file and stop.

5. Install it:

       sudo install -m 0755 anyone-host-linux-amd64 /usr/local/bin/anyone-host

## Check it works

    anyone-host --version

It prints `anyone-host` and a version number, such as `anyone-host 0.1.0`.

Next: [put your first site online](first-site.md).

## Updating later

anyone-host never updates itself on its own. To check for a new version:

    sudo anyone-host update

Why it is safe: it downloads `SHA256SUMS` and `SHA256SUMS.sig` first and checks the signature with
the release key built into the program you have. Only then does it download the new program and
check its fingerprint. It asks before it replaces anything, runs the new program once to check it
starts, and keeps the old one if anything fails. To answer yes for you (in a script), add `--yes`.

An update replaces only the program. If a new version writes the watchdog's or nginx's settings
differently, `sudo anyone-host status` (and the next `update`) say so; then run
`sudo anyone-host setup` again to rewrite them.

`update` talks to GitHub directly, so GitHub sees your server's IP address when you run it (see
[privacy](privacy.md)).
