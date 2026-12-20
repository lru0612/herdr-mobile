#!/bin/sh
# Copy the bridge extension to pi's global extension dir. New pi processes
# load it at start; running ones only after /reload (never done for the user).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
dest="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/herdr-mobile-bridge"
mkdir -p "$dest"
# Install the manifest last so first-time discovery cannot see missing files.
for file in branches.js index.js pi.js; do
  node --check "$here/bridge/$file"
done
for file in branches.js index.js pi.js package.json; do
  cp "$here/bridge/$file" "$dest/$file.tmp"
  mv "$dest/$file.tmp" "$dest/$file"
done
echo "installed $dest"
