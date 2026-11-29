#!/bin/bash
# Package a committed revision with self-contained bootstrap entry points.
set -euo pipefail

revision=${1:?Pass the committed Git revision.}
destination=${2:?Pass the output directory.}
repository=${3:?Pass the public GitHub repository URL.}
revision=$(git rev-parse --verify "$revision^{commit}")
if [[ ! "$repository" =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\.git$ ]]; then
    printf 'Expected an HTTPS GitHub repository URL ending in .git.\n' >&2
    exit 1
fi
mkdir -p -- "$destination"
destination=$(cd -- "$destination" && pwd)
files=(README.md install.sh install.ps1 deploy.sh deploy.ps1 agent-hooks.sh agent-hooks.ps1 layouts mods)
git archive --format=tar.gz --prefix=my-herdr-mod/ -o "$destination/my-herdr-mod.tar.gz" "$revision" -- "${files[@]}"
git archive --format=zip --prefix=my-herdr-mod/ -o "$destination/my-herdr-mod.zip" "$revision" -- "${files[@]}"
git show "$revision:install.sh" | awk -v repo="$repository" -v sha="$revision" '
    $0 == "release_repo=\047\047" { print "release_repo=\047" repo "\047"; next }
    $0 == "release_revision=\047\047" { print "release_revision=\047" sha "\047"; next } { print }' > "$destination/install.sh"
git show "$revision:install.ps1" | awk -v repo="$repository" -v sha="$revision" '
    $0 == "    $releaseRepo = \047\047" { print "    $releaseRepo = \047" repo "\047"; next }
    $0 == "    $releaseRevision = \047\047" { print "    $releaseRevision = \047" sha "\047"; next } { print }' > "$destination/install.ps1"
grep -Fq "release_repo='$repository'" "$destination/install.sh"
grep -Fq "\$releaseRepo = '$repository'" "$destination/install.ps1"
grep -Fq "release_revision='$revision'" "$destination/install.sh"
grep -Fq "\$releaseRevision = '$revision'" "$destination/install.ps1"
files=(install.sh install.ps1 my-herdr-mod.tar.gz my-herdr-mod.zip)
cd -- "$destination"
if command -v sha256sum >/dev/null; then sha256sum "${files[@]}" > SHA256SUMS.txt
else shasum -a 256 "${files[@]}" > SHA256SUMS.txt; fi
