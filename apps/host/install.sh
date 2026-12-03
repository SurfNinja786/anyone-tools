#!/bin/sh
# Installs anyone-host from https://github.com/__REPO__/releases
#
# Short on purpose: read it before you run it. It downloads one program, checks that the release's
# SHA256SUMS was signed by the anyone-host release key, checks the program's SHA-256 against that
# list, and copies it to /usr/local/bin/anyone-host. It changes nothing else.
#
# The signature check needs OpenSSL 3 (Debian 12, Ubuntu 22.04 and newer have it). Without it the
# script prints how to check by hand and stops, unless you pass --skip-signature-check:
#   curl -fsSL <install URL> | sudo sh -s -- --skip-signature-check
# A copy built without a release key (a test build) refuses to run at all, even with that option.
set -eu

REPO="__REPO__"
# The release signing key (Ed25519), as hex and as the body of a PEM public key file.
RELEASE_KEY_HEX="__RELEASE_PUBLIC_KEY_HEX__"
RELEASE_KEY_SPKI="__RELEASE_PUBLIC_KEY_SPKI__"
BASE_URL="${ANYONE_HOST_BASE_URL:-https://github.com/$REPO/releases/latest/download}"
INSTALL_DIR="${ANYONE_HOST_INSTALL_DIR:-/usr/local/bin}"
SKIP_SIGNATURE=0

for arg in "$@"; do
  case "$arg" in
    --skip-signature-check) SKIP_SIGNATURE=1 ;;
    *) echo "unknown option: $arg (the only option is --skip-signature-check)" >&2; exit 2 ;;
  esac
done

if [ "$RELEASE_KEY_HEX" = UNSET ]; then
  if [ "$SKIP_SIGNATURE" -eq 1 ]; then
    echo "This copy of install.sh has no release key, so it cannot be trusted at all. Download install.sh from the official release page." >&2
  else
    echo "This install.sh was built without a release signing key, so it cannot check the signature." >&2
    echo "Nothing was installed. Download install.sh from the official release page." >&2
  fi
  exit 1
fi

case "$(uname -m)" in
  x86_64 | amd64) ARCH=amd64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) echo "anyone-host runs on amd64 and arm64 only, not $(uname -m)." >&2; exit 1 ;;
esac
FILE="anyone-host-linux-$ARCH"

if [ "$INSTALL_DIR" = /usr/local/bin ] && [ "$(id -u)" -ne 0 ]; then
  echo "Run this as root, for example: curl -fsSL <install URL> | sudo sh" >&2
  exit 1
fi

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto-redir =https -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    # --https-only states the intent, but GNU wget applies it only to recursive downloads: it does
    # not stop a redirect to http://. The signature and the SHA-256 checks below still apply.
    wget --https-only -q -O "$2" "$1"
  else
    echo "Install curl or wget first: apt-get install -y curl" >&2
    exit 1
  fi
}

# OpenSSL 3 can check a raw Ed25519 signature (pkeyutl -rawin); 1.1.1 cannot.
have_openssl3() {
  command -v openssl >/dev/null 2>&1 || return 1
  case "$(openssl version 2>/dev/null)" in
    "OpenSSL "[3-9].*) return 0 ;;
    *) return 1 ;;
  esac
}

# The release key's fingerprint: the SHA-256 of its 32 raw bytes (the end of the DER key openssl
# reads from the PEM file). sign-release.ts prints the same value for the project README.
key_fingerprint() {
  openssl pkey -pubin -in "$1" -outform DER | tail -c 32 | sha256sum | cut -d ' ' -f 1
}

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if [ "$SKIP_SIGNATURE" -eq 0 ]; then
  if ! have_openssl3; then
    {
      echo "Checking the release signature needs OpenSSL 3, and this machine has: $(openssl version 2>/dev/null || echo 'no openssl')."
      echo "Nothing was installed. Either:"
      echo
      echo "1. Check the signature on a machine with OpenSSL 3 (Debian 12, Ubuntu 22.04 or newer). Download"
      echo "   $BASE_URL/SHA256SUMS and $BASE_URL/SHA256SUMS.sig"
      echo "   into an empty folder, then run there:"
      echo
      # printf, not echo: dash's echo would turn the \n into real line breaks.
      printf '%s\n' "    printf -- '-----BEGIN PUBLIC KEY-----\\n%s\\n-----END PUBLIC KEY-----\\n' '$RELEASE_KEY_SPKI' > anyone-host-release.pem"
      echo "    openssl pkeyutl -verify -rawin -pubin -inkey anyone-host-release.pem -in SHA256SUMS -sigfile SHA256SUMS.sig"
      echo
      echo "   It must print \"Signature Verified Successfully\". The release key is $RELEASE_KEY_HEX."
      echo "   Then run this script again with --skip-signature-check, and check that the SHA-256 it installs"
      echo "   matches that SHA256SUMS: sha256sum $INSTALL_DIR/anyone-host"
      echo
      echo "2. Or install on the SHA-256 checksum alone (it still protects against a damaged download):"
      echo "   curl -fsSL <install URL> | sudo sh -s -- --skip-signature-check"
    } >&2
    exit 1
  fi
fi

echo "Downloading $FILE ..."
download "$BASE_URL/$FILE" "$TMP/$FILE"
download "$BASE_URL/SHA256SUMS" "$TMP/SHA256SUMS"

if [ "$SKIP_SIGNATURE" -eq 0 ]; then
  echo "Checking the release signature ..."
  download "$BASE_URL/SHA256SUMS.sig" "$TMP/SHA256SUMS.sig"
  printf -- '-----BEGIN PUBLIC KEY-----\n%s\n-----END PUBLIC KEY-----\n' "$RELEASE_KEY_SPKI" > "$TMP/release-key.pem"
  if ! openssl pkeyutl -verify -rawin -pubin -inkey "$TMP/release-key.pem" \
      -in "$TMP/SHA256SUMS" -sigfile "$TMP/SHA256SUMS.sig" >/dev/null 2>&1; then
    echo "The signature on SHA256SUMS is not valid for the anyone-host release key. The files may have been changed. Nothing was installed." >&2
    exit 1
  fi
  echo "The release signature is valid."
  echo "Release key fingerprint: $(key_fingerprint "$TMP/release-key.pem")"
  echo "  (It must match the release key fingerprint in the anyone-host README.)"
else
  echo "WARNING: the release signature was not checked (--skip-signature-check). Only the SHA-256 checksum is." >&2
fi

echo "Checking its SHA-256 checksum ..."
if ! grep " $FILE\$" "$TMP/SHA256SUMS" > "$TMP/expected"; then
  echo "SHA256SUMS has no line for $FILE. Nothing was installed." >&2
  exit 1
fi
if ! (cd "$TMP" && sha256sum -c expected >/dev/null 2>&1); then
  echo "Checksum mismatch: the download is damaged or was changed. Nothing was installed." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
install -m 0755 "$TMP/$FILE" "$INSTALL_DIR/anyone-host"
echo "Installed $INSTALL_DIR/anyone-host"
echo "Next step: sudo anyone-host setup"
