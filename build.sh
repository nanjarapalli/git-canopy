#!/usr/bin/env bash
# Builds git-canopy for Linux, Windows and macOS into dist/.
# Usage: ./build.sh [version]   (default: the VERSION file)
# Every binary carries its version and build time: git canopy --version
set -euo pipefail
cd "$(dirname "$0")"
version="${1:-$(cat VERSION)}"
built="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
rm -rf dist && mkdir -p dist
for target in linux/amd64 linux/arm64 windows/amd64 windows/arm64 darwin/amd64 darwin/arm64; do
  os="${target%/*}"; arch="${target#*/}"
  out="dist/git-canopy-${os}-${arch}"
  flags="-s -w -X main.version=$version -X main.buildTime=$built"
  # Windows: GUI program, so a double-click opens no console window
  [ "$os" = windows ] && out="$out.exe" && flags="$flags -H windowsgui"
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "$flags" -o "$out" .
  echo "built $out"
done
echo "version $version, build time $built"
