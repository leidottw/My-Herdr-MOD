#!/bin/bash
# Install the personal Herdr workspace on macOS or Linux.
set -euo pipefail
shopt -s dotglob nullglob
export LC_ALL=C

repo=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
layout=leidottw-workspace
entries=(mods/leidottw-agents mods/leidottw-tabs mods/leidottw-tasks "layouts/$layout.json")
metadata=(gpui-kit.d.ts jsconfig.json)

fail() { printf 'Herdr workspace: %s\n' "$*" >&2; exit 1; }
jq_bin=$(command -v jq) || fail 'Install jq before running this installer.'
. "$repo/agent-hooks.sh"

path_kind() {
    if [[ -L "$1" ]]; then fail "Unsupported file type: $1"; fi
    if [[ -f "$1" ]]; then printf 'file\n'
    elif [[ -d "$1" ]]; then printf 'directory\n'
    elif [[ -e "$1" ]]; then fail "Unsupported file type: $1"
    fi
    return 0
}

ensure_directory() {
    local kind
    kind=$(path_kind "$1")
    case "$kind" in
        '') mkdir -- "$1" ;;
        directory) return 0 ;;
        *) fail "Expected a directory: $1" ;;
    esac
}

sha256() {
    local value
    if command -v sha256sum >/dev/null; then value=$(sha256sum) || return
    else value=$(shasum -a 256) || return
    fi
    printf '%s\n' "${value%% *}"
}

fingerprint_records() {
    local path=$1 rel=$2 entry=$3 kind digest child name escaped
    kind=$(path_kind "$path") || return 1
    case "$kind" in
        file) digest=$(sha256 < "$path") || return 1 ;;
        directory) digest=directory ;;
        *) fail "Path disappeared while reading: $path" ;;
    esac
    escaped=$("$jq_bin" -an --arg path "$rel" '$path') || return 1
    printf '[%s, "%s"]\n' "$escaped" "$digest"
    if [[ "$kind" = directory ]]; then
        for child in "$path"/*; do
            name=${child##*/}
            if [[ "$entry" = mods/* && -z "$rel" && ( "$name" = gpui-kit.d.ts || "$name" = jsconfig.json ) && -f "$child" && ! -L "$child" ]]; then
                continue
            fi
            fingerprint_records "$child" "$rel/$name" "$entry" || return 1
        done
    fi
}

fingerprint() {
    local kind records
    kind=$(path_kind "$1") || return 1
    [[ -n "$kind" ]] || return 0
    records=$(fingerprint_records "$1" '' "$2") || return 1
    # Match the already deployed manifest format, including spaces and Unicode escapes.
    printf '[%s]' "${records//$'\n'/, }" | sha256
}

validate_manifest() {
    "$jq_bin" -e --args '$ARGS.positional as $entries | . == {} or
        (type == "object" and keys == ($entries | sort) and all(.[]; type == "string" and test("^[0-9a-f]{64}$")))' \
        "${entries[@]}" <<< "$1" >/dev/null || fail 'Invalid deployment manifest.'
}

manifest_value() { "$jq_bin" -r --arg entry "$2" '.[$entry] // ""' <<< "$1"; }

same_manifest() {
    "$jq_bin" -en --argjson one "$1" --argjson two "$2" '$one == $two' >/dev/null
}

source_manifest() {
    local result='{}' entry source expected kind digest
    for entry in "${entries[@]}"; do
        source=$repo/$entry
        if [[ "$entry" = mods/* ]]; then expected=directory; else expected=file; fi
        kind=$(path_kind "$source") || return 1
        [[ "$kind" = "$expected" ]] || fail "Missing or invalid package entry: $source"
        digest=$(fingerprint "$source" "$entry") || return 1
        result=$("$jq_bin" -c --arg entry "$entry" --arg hash "$digest" '.[$entry] = $hash' <<< "$result") || return 1
    done
    printf '%s\n' "$result"
}

verify_current() {
    local manifest=$1 entry destination current expected conflicts=''
    for entry in "${entries[@]}"; do
        destination=$target/$entry
        current=$(fingerprint "$destination" "$entry")
        expected=$(manifest_value "$manifest" "$entry")
        if [[ "$current" != "$expected" ]]; then conflicts+=$'\n  '"$destination"; fi
    done
    if [[ -n "$conflicts" ]]; then fail "These paths contain local changes or unmanaged files:$conflicts"; fi
}

recover_deployment() {
    local kind plan before after manifest i entry destination backup staged old new backup_digest current conflicts=''
    kind=$(path_kind "$state/pending")
    [[ -n "$kind" ]] || return 0
    [[ "$kind" = directory ]] || fail "Expected a directory: $state/pending"
    plan=$(config_object "$state/pending/plan.json")
    before=$("$jq_bin" -ce '.before | objects' <<< "$plan")
    after=$("$jq_bin" -ce '.after | objects' <<< "$plan")
    validate_manifest "$before"
    validate_manifest "$after"
    manifest=$(config_object "$state/manifest.json")
    if ! same_manifest "$manifest" "$after"; then
        same_manifest "$manifest" "$before" || fail "Cannot reconcile the deployment manifest with $state/pending"
        for ((i = ${#entries[@]}-1; i >= 0; i--)); do
            entry=${entries[i]}
            destination=$target/$entry
            backup=$state/pending/old-$i
            staged=$state/pending/new-$i
            old=$(manifest_value "$before" "$entry")
            new=$(manifest_value "$after" "$entry")
            backup_digest=$(fingerprint "$backup" "$entry")
            if [[ -z "$backup_digest" && ( -n "$old" || -z "$new" || -e "$staged" ) ]]; then continue; fi
            current=$(fingerprint "$destination" "$entry")
            if [[ "$backup_digest" != "$old" || ( -n "$current" && "$current" != "$new" ) ]]; then
                conflicts+=$'\n  '"$destination"
                continue
            fi
            if [[ -n "$current" ]]; then mv -- "$destination" "$staged"; fi
            if [[ -n "$backup_digest" ]]; then mv -- "$backup" "$destination"; fi
        done
        [[ -z "$conflicts" ]] || fail "Local changes prevent recovery. Backups are in $state/pending:$conflicts"
    fi
    mv -- "$state/pending" "$state/staging"
    rm -rf -- "$state/staging"
}

recover_on_exit() {
    local status=$?
    trap - EXIT
    recover_deployment
    exit "$status"
}

apply_deployment() {
    local before=$1 after=$2 i entry old new source staged file destination current
    if same_manifest "$before" "$after"; then return; fi
    ensure_directory "$state/staging"
    write_config "$state/staging/plan.json" \
        "$("$jq_bin" -cn --argjson before "$before" --argjson after "$after" '{$before, $after}')"
    for i in "${!entries[@]}"; do
        entry=${entries[i]}
        old=$(manifest_value "$before" "$entry")
        new=$(manifest_value "$after" "$entry")
        if [[ -z "$new" || "$old" = "$new" ]]; then continue; fi
        source=$repo/$entry
        staged=$state/staging/new-$i
        cp -Rp -- "$source" "$staged"
        if [[ -n "$old" && "$entry" = mods/* ]]; then
            for file in "${metadata[@]}"; do
                if [[ -f "$target/$entry/$file" && ! -L "$target/$entry/$file" ]]; then
                    cp -p -- "$target/$entry/$file" "$staged/$file"
                fi
            done
        fi
        [[ $(fingerprint "$staged" "$entry") = "$new" ]] || fail "Source changed during staging: $source"
    done
    mv -- "$state/staging" "$state/pending"
    trap recover_on_exit EXIT
    for i in "${!entries[@]}"; do
        entry=${entries[i]}
        old=$(manifest_value "$before" "$entry")
        new=$(manifest_value "$after" "$entry")
        [[ "$old" != "$new" ]] || continue
        destination=$target/$entry
        current=$(fingerprint "$destination" "$entry")
        [[ "$current" = "$old" ]] || fail "Path changed during deployment: $destination"
        if [[ -n "$old" ]]; then mv -- "$destination" "$state/pending/old-$i"; fi
        if [[ -n "$new" ]]; then mv -- "$state/pending/new-$i" "$destination"; fi
    done
    write_config "$state/manifest.json" "$after"
    trap - EXIT
    recover_deployment
}

deploy() (
    local operation=$1 manifest desired kind lock
    if [[ "$operation" = status || "$operation" = uninstall || "$operation" = disable-hooks ]]; then
        if [[ ! -e "$target/.leidottw-herdr-mods" && ! -L "$target/.leidottw-herdr-mods" ]]; then
            printf 'The workspace is not installed by this project.\n'; return
        fi
    fi
    mkdir -p -- "$target"
    target=$(cd -P -- "$target" && pwd)
    [[ "$target" != "$repo" ]] || fail 'Use a Herdr app home separate from this Git checkout.'
    state=$target/.leidottw-herdr-mods
    ensure_directory "$state"
    lock=$state/lock
    kind=$(path_kind "$lock")
    [[ -z "$kind" || "$kind" = file ]] || fail "Invalid lock file: $lock"
    exec 9>>"$lock"
    if command -v flock >/dev/null; then
        flock -n 9 || fail 'Could not lock the Herdr deployment. Retry after the other command finishes.'
    else
        lockf -t 0 9 || fail 'Could not lock the Herdr deployment. Retry after the other command finishes.'
    fi

    kind=$(path_kind "$state/staging")
    if [[ "$kind" = directory ]]; then rm -rf -- "$state/staging"; fi
    ensure_directory "$target/mods"
    ensure_directory "$target/layouts"
    recover_deployment
    complete_agent_hook_changes "$state"
    manifest=$(config_object "$state/manifest.json")
    validate_manifest "$manifest"
    verify_current "$manifest"

    case "$operation" in
        enable-hooks) configure_agent_hooks "$target" "$state" yes; return ;;
        disable-hooks) configure_agent_hooks "$target" "$state" no; return ;;
        uninstall) configure_agent_hooks "$target" "$state" no; desired='{}' ;;
        status)
            if [[ "$manifest" = '{}' ]]; then printf 'The workspace is not installed.\n'
            elif same_manifest "$manifest" "$(source_manifest)"; then printf 'The installed workspace matches this checkout.\n'
            else printf 'The checkout differs from the installed workspace. Run sync to apply it.\n'
            fi
            return
            ;;
        sync|update)
            [[ "$manifest" != '{}' ]] || fail 'The workspace is not installed. Run install to enable it.'
            [[ "$operation" != update ]] || return 0
            desired=$(source_manifest)
            ;;
        install) desired=$(source_manifest) ;;
    esac
    apply_deployment "$manifest" "$desired"
    if [[ "$operation" = uninstall ]]; then
        printf '%s is unplugged from %s\n' "$layout" "$target"
    else
        if [[ -f "$state/agent-hooks.json" ]]; then configure_agent_hooks "$target" "$state" yes; fi
        printf '%s is ready in %s\n' "$layout" "$target"
    fi
)

target=${HERDR_APP_HOME:-"${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app"}
if [[ "${1:-}" = --home ]]; then
    [[ $# -ge 3 && -n "$2" ]] || fail 'Usage: bash deploy.sh [--home PATH] COMMAND'
    target=$2
    shift 2
fi
if [[ "$target" = '~/'* ]]; then target=$HOME/${target:2}; fi
if [[ "$target" != /* ]]; then target=$PWD/$target; fi
[[ $# -eq 1 ]] || fail 'Usage: bash deploy.sh [--home PATH] {install|sync|update|status|uninstall|enable-hooks|disable-hooks}'
case "$1" in
    install|sync|status|uninstall|enable-hooks|disable-hooks) deploy "$1" ;;
    update)
        deploy update
        git -C "$repo" pull --ff-only
        exec /bin/bash "$repo/deploy.sh" --home "$target" sync
        ;;
    *) fail "Unknown command: $1" ;;
esac
