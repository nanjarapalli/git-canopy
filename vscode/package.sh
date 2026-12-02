#!/usr/bin/env bash
# Builds one .vsix per platform into ../dist/, each with its canopy program.
# Needs the binaries from ../build.sh and vsce (VSCE=path/to/vsce).
set -euo pipefail
cd "$(dirname "$0")"
version="$(cat ../VERSION)"
VSCE="${VSCE:-vsce}"
cp ../LICENSE LICENSE # the stores show it; Open VSX requires one
trap 'rm -f LICENSE' EXIT
node -e "const f='package.json',p=require('./'+f);p.version='$version';require('fs').writeFileSync(f,JSON.stringify(p,null,2)+'\n')"
for pair in linux-x64:linux-amd64 linux-arm64:linux-arm64 win32-x64:windows-amd64.exe win32-arm64:windows-arm64.exe darwin-x64:darwin-amd64 darwin-arm64:darwin-arm64; do
  target="${pair%%:*}"; src="../dist/git-canopy-${pair#*:}"
  rm -rf bin && mkdir bin
  case "$target" in win32-*) cp "$src" bin/git-canopy.exe ;; *) cp "$src" bin/git-canopy && chmod +x bin/git-canopy ;; esac
  "$VSCE" package --target "$target" --out "../dist/canopy-$target-$version.vsix" >/dev/null
  echo "built ../dist/canopy-$target-$version.vsix"
done
rm -rf bin
