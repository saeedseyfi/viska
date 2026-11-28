#!/bin/sh
# Installs viska to ~/.local/bin from GitHub Releases. Needs no root.
#   curl -fsSL https://github.com/saeedseyfi/viska/releases/latest/download/install.sh | sh
# Set VISKA_VERSION to install a given tag, such as v0.1.0.
set -eu

REPO="saeedseyfi/viska"
DEST="${VISKA_INSTALL_DIR:-$HOME/.local/bin}"

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) echo "viska: unsupported OS $(uname -s); on Windows use WSL" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) echo "viska: unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac

if [ -n "${VISKA_VERSION:-}" ]; then
  base="https://github.com/$REPO/releases/download/$VISKA_VERSION"
else
  base="https://github.com/$REPO/releases/latest/download"
fi
asset="viska-$os-$arch"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$base/$asset" -o "$tmp/viska"
curl -fsSL "$base/$asset.sha256" -o "$tmp/viska.sha256"

want="$(cut -d ' ' -f 1 < "$tmp/viska.sha256")"
if command -v sha256sum >/dev/null 2>&1; then
  got="$(sha256sum "$tmp/viska" | cut -d ' ' -f 1)"
else
  got="$(shasum -a 256 "$tmp/viska" | cut -d ' ' -f 1)"
fi
if [ "$want" != "$got" ]; then
  echo "viska: checksum mismatch for $asset" >&2
  exit 1
fi

mkdir -p "$DEST"
chmod 755 "$tmp/viska"
mv "$tmp/viska" "$DEST/viska"
echo "viska installed at $DEST/viska"
case ":$PATH:" in
  *":$DEST:"*) ;;
  *) echo "Add $DEST to your PATH, or run $DEST/viska" ;;
esac
