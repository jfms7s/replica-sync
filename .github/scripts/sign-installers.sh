#!/usr/bin/env bash
# Signs the updater installers of a release, run by the signing step of the `sign` and
# `dry-run-sign` jobs in release.yml: the only step that gets the updater key.
#
# Usage: sign-installers.sh <dir> <version>
#
# Signs the one Windows setup .exe (`*_x64-setup.exe`) and the one AppImage (`*_amd64.AppImage`)
# in <dir>, writing `<file>.sig` beside each, with the version bound into the signature as
# `tauri build` does. Fails unless there is exactly one of each and nothing else.
#
# The key comes from TAURI_SIGNING_PRIVATE_KEY and TAURI_SIGNING_PRIVATE_KEY_PASSWORD, which
# `tauri signer sign` reads itself; this script never reads, prints or passes them on.
# Never add `set -x` here.
#
# The Tauri CLI is app/node_modules/.bin/tauri, installed in an earlier step of the job with
# `npm ci --ignore-scripts`. It is run directly (its own JS wrapper and native binary), not
# through `npm run` or `npx`, so no package script and no other dependency's code runs while
# the key is in the environment.
set -euo pipefail

dir="${1:?usage: sign-installers.sh <dir> <version>}"
version="${2:?usage: sign-installers.sh <dir> <version>}"
tauri=app/node_modules/.bin/tauri

if [ ! -x "$tauri" ]; then
  echo "::error::$tauri is not installed; run npm ci --ignore-scripts in app first"
  exit 1
fi
if [ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]; then
  echo "::error::TAURI_SIGNING_PRIVATE_KEY is not set"
  exit 1
fi

shopt -s nullglob
installers=()
for pattern in '*_x64-setup.exe' '*_amd64.AppImage'; do
  found=("$dir"/$pattern)
  if [ "${#found[@]}" -ne 1 ]; then
    echo "::error::expected one $pattern in $dir, found ${#found[@]}"
    exit 1
  fi
  installers+=("${found[0]}")
done
# The build jobs hand over exactly the installer each, so anything else in <dir> (a hidden file
# or a folder too) means the handoff is not what it should be: fail rather than pass it on.
shopt -s dotglob
everything=("$dir"/*)
shopt -u dotglob
if [ "${#everything[@]}" -ne "${#installers[@]}" ]; then
  echo "::error::expected only the two installers in $dir, found:"
  printf '  %s\n' "${everything[@]##*/}"
  exit 1
fi

for f in "${installers[@]}"; do
  # No stdin, so a missing password fails instead of waiting for a prompt.
  "$tauri" signer sign --app-version "$version" "$f" < /dev/null
  if [ ! -s "$f.sig" ]; then
    echo "::error::tauri signer sign wrote no $f.sig"
    exit 1
  fi
done
