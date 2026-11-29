#!/bin/bash
# Bootstrap My Herdr MOD from a Git checkout managed by the installer.
set -euo pipefail

# GitHub release packaging fills this in with the publishing repository.
release_repo=''
release_revision=''
repository=${1:-${MY_HERDR_MOD_REPO:-$release_repo}}
if [[ -z "$repository" && -n "${BASH_SOURCE[0]:-}" ]]; then
    repository=$(git -C "$(dirname -- "${BASH_SOURCE[0]}")" remote get-url origin 2>/dev/null || :)
fi
if [[ -z "$repository" ]]; then
    printf 'Pass the repository URL to install.sh, or use the install.sh asset from a published release.\n' >&2
    exit 1
fi
command -v git >/dev/null || { printf 'Install Git before installing My Herdr MOD.\n' >&2; exit 1; }

checkout=${MY_HERDR_MOD_CHECKOUT:-"${XDG_DATA_HOME:-$HOME/.local/share}/my-herdr-mod/source"}
if [[ "$checkout" != /* ]]; then checkout=$PWD/$checkout; fi
parent=${checkout%/*}
mkdir -p -- "$parent"
exec 7>>"$parent/.my-herdr-mod-install.lock"
if command -v flock >/dev/null; then flock -n 7; else lockf -t 0 7; fi || {
    printf 'Another My Herdr MOD install is running.\n' >&2
    exit 1
}

if [[ ! -e "$checkout" && ! -L "$checkout" ]]; then
    staging=$(mktemp -d "$parent/.my-herdr-mod.XXXXXXXX")
    trap 'rm -rf -- "$staging"' EXIT
    GIT_TERMINAL_PROMPT=0 git clone -- "$repository" "$staging/source" </dev/null
    if [[ ! -f "$staging/source/deploy.sh" ]]; then
        printf 'The repository does not contain deploy.sh.\n' >&2
        exit 1
    fi
    if [[ -n "$release_revision" && "$repository" = "$release_repo" ]]; then
        git -C "$staging/source" checkout --detach "$release_revision"
        git -C "$staging/source" config my-herdr-mod.release-repo "$release_repo"
    fi
    mv -- "$staging/source" "$checkout"
else
    origin=$(git -C "$checkout" config --local --get remote.origin.url 2>/dev/null || :)
    if [[ "$origin" != "$repository" || ! -d "$checkout/.git" || ! -f "$checkout/deploy.sh" || -L "$checkout" ]]; then
        printf 'Refusing to replace an existing directory: %s\n' "$checkout" >&2
        exit 1
    fi
fi

/bin/bash "$checkout/deploy.sh" install
if [[ -n "$release_revision" && "$(git -C "$checkout" config --local --get my-herdr-mod.release-repo || :)" = "$release_repo" &&
      "$(git -C "$checkout" rev-parse HEAD)" != "$release_revision" ]]; then
    /bin/bash "$checkout/deploy.sh" update --revision "$release_revision"
fi
