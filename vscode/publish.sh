#!/usr/bin/env bash
# Publishes the six .vsix files of the current version from this computer.
# The Marketplace normally goes through the GitHub workflow
# (.github/workflows/publish-vscode.yml); this script is for Open VSX or an
# organization-scoped Marketplace token.
#   OVSX_PAT=... ./vscode/publish.sh   -> Open VSX (VSCodium and others)
#   VSCE_PAT=... ./vscode/publish.sh   -> VS Code Marketplace
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(cat VERSION)"
files=(dist/canopy-*-"$version".vsix)
[ -e "${files[0]}" ] || { echo "no packages for $version in dist/; run ./vscode/package.sh"; exit 1; }
if [ -n "${VSCE_PAT:-}" ]; then
  ${VSCE:-npx --yes @vscode/vsce} publish --skip-license --packagePath "${files[@]}" -p "$VSCE_PAT"
fi
if [ -n "${OVSX_PAT:-}" ]; then
  for f in "${files[@]}"; do ${OVSX:-npx --yes ovsx} publish "$f" -p "$OVSX_PAT"; done
fi
[ -n "${VSCE_PAT:-}${OVSX_PAT:-}" ] || echo "set VSCE_PAT and/or OVSX_PAT"
