#!/bin/bash
# Install My Herdr MOD on macOS or Linux.
set -euo pipefail
shopt -s dotglob nullglob
export LC_ALL=C

repo=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
layout=my-herdr-mod
state_name=.$layout
previous_prefix=task-workspace
previous_state_name=.herdr-$previous_prefix
legacy_prefix=leidottw
legacy_layout=$legacy_prefix-workspace
legacy_state_name=.$legacy_prefix-herdr-mods
current_entries=("mods/$layout-agents" "mods/$layout-tabs" "mods/$layout-tasks" "layouts/$layout.json")
previous_entries=("mods/$previous_prefix-agents" "mods/$previous_prefix-tabs" "mods/$previous_prefix-tasks" "layouts/$previous_prefix.json")
legacy_entries=("mods/$legacy_prefix-agents" "mods/$legacy_prefix-tabs" "mods/$legacy_prefix-tasks" "layouts/$legacy_layout.json")
entries=("${current_entries[@]}")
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
        (type == "object" and (keys == ($entries[:4] | sort) or keys == ($entries[4:8] | sort) or keys == ($entries[8:] | sort)) and
         all(.[]; type == "string" and test("^[0-9a-f]{64}$")))' \
        "${current_entries[@]}" "${previous_entries[@]}" "${legacy_entries[@]}" <<< "$1" >/dev/null || fail 'Invalid deployment manifest.'
}

manifest_value() { "$jq_bin" -r --arg entry "$2" '.[$entry] // ""' <<< "$1"; }

same_manifest() {
    "$jq_bin" -en --argjson one "$1" --argjson two "$2" '$one == $two' >/dev/null
}

source_manifest() {
    local result='{}' entry source expected kind digest
    for entry in "${current_entries[@]}"; do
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
    local before=$1 after=$2 i entry old new source staged file destination current metadata_entry candidate prefix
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
        metadata_entry=$entry
        if [[ -z "$old" && "$entry" = "mods/$layout-"* ]]; then
            for prefix in "$previous_prefix" "$legacy_prefix"; do
                candidate=mods/$prefix-${entry#mods/"$layout"-}
                if [[ -n $(manifest_value "$before" "$candidate") ]]; then metadata_entry=$candidate; break; fi
            done
        fi
        if [[ "$entry" = mods/* && -n $(manifest_value "$before" "$metadata_entry") ]]; then
            for file in "${metadata[@]}"; do
                if [[ -f "$target/$metadata_entry/$file" && ! -L "$target/$metadata_entry/$file" ]]; then
                    cp -p -- "$target/$metadata_entry/$file" "$staged/$file"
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

migrate_presentation() {
    local old_prefix=$1 old_layout=$2
    local saved=$target/layouts/.state/$old_layout.json renamed=$target/layouts/.state/$layout.json
    local contents part source destination
    if [[ -f "$saved" && ! -L "$saved" && ! -e "$renamed" && ! -L "$renamed" ]]; then
        if contents=$("$jq_bin" -ce --arg old "$old_prefix" --arg new "$layout" '
            objects | walk(if type == "object" and (.mod == ($old + "-agents") or
              .mod == ($old + "-tabs") or .mod == ($old + "-tasks"))
              then .mod |= ($new + ltrimstr($old)) else . end)' "$saved"); then
            write_config "$renamed" "$contents"
        fi
    fi
    for part in agents tabs tasks; do
        source=$target/data/$old_prefix-$part
        destination=$target/data/$layout-$part
        if [[ -d "$source" && ! -L "$source" && ! -e "$destination" && ! -L "$destination" ]]; then
            cp -Rp -- "$source" "$destination"
        fi
    done
}

saved_layout() {
    if [[ -f "$target/shared.json" ]]; then
        "$jq_bin" -r '.layout | strings' "$target/shared.json" 2>/dev/null || :
    fi
}

select_layout() {
    local name=$1 app reply attempt shared_file=$target/shared.json settings
    app=$(command -v herdr-app || :)
    if [[ -z "$app" && -x "$HOME/.local/bin/herdr-app" ]]; then app=$HOME/.local/bin/herdr-app; fi
    if [[ -z "$app" && -x /Applications/Herdr.app/Contents/MacOS/Herdr ]]; then app=/Applications/Herdr.app/Contents/MacOS/Herdr; fi
    if [[ -z "$app" ]]; then
        [[ ! -e "$shared_file" && ! -L "$shared_file" ]] || fail 'Cannot select a layout: herdr-app was not found.'
        return 0
    fi

    for attempt in 1 2 3; do
        if reply=$(HERDR_APP_HOME="$target" "$app" do layout.switch --name "$name" 2>&1); then
            printf 'Selected the %s layout.\n' "$name"
            return
        fi
        case "$reply" in
            *'no Herdr window at'*'(os error 2)'*|*'no Herdr window at'*'(os error 61)'*|*'no Herdr window at'*'(os error 111)'*)
                # An absent or stale socket means the next window reads the saved selection.
                path_kind "$shared_file" >/dev/null
                settings=$(config_object "$shared_file") || fail "Cannot read $shared_file"
                settings=$("$jq_bin" -c --arg layout "$name" '.layout = $layout' <<< "$settings")
                write_config "$shared_file" "$settings"
                printf 'Herdr will open with the %s layout.\n' "$name"
                return
                ;;
        esac
        if [[ "$attempt" != 3 ]]; then sleep 0.25; fi
    done
    fail "Could not select the $name layout: $reply"
}

take_lock() {
    if command -v flock >/dev/null; then flock -n "$1"
    else lockf -t 0 "$1"
    fi || fail 'Another My Herdr MOD operation is running. Retry after it finishes.'
}

record_update_source() {
    local file=$target/$state_name/update-source.json prefix release_repo
    if prefix=$(git -C "$repo" rev-parse --show-prefix 2>/dev/null) && [[ -z "$prefix" ]]; then
        release_repo=$(git -C "$repo" config --local --get my-herdr-mod.release-repo || :)
        write_config "$file" "$("$jq_bin" -cn --arg checkout "$repo" --arg releaseRepo "$release_repo" '{$checkout, $releaseRepo}')"
    elif [[ -f "$file" ]]; then
        rm -f -- "$file"
    fi
}

write_update_status() {
    write_config "$update_state/update-status.json" "$("$jq_bin" -cn --arg revision "$update_revision" \
        --arg status "$1" --argjson started "$update_started" '{$revision, $status, $started}')"
}

finish_update() {
    local result=$?
    trap - EXIT
    if [[ "$result" = 0 ]]; then write_update_status completed; else write_update_status failed; fi
    exit "$result"
}

apply_approved_update() (
    update_revision=$1
    [[ "$update_revision" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || fail 'Invalid update revision.'
    update_state=$target/$state_name
    [[ $(path_kind "$update_state") = directory ]] || fail 'Install My Herdr MOD before updating.'
    path_kind "$update_state/update-lock" >/dev/null
    exec 8>>"$update_state/update-lock"
    take_lock 8
    update_started=$(date +%s)
    write_update_status running
    trap finish_update EXIT

    deploy update
    local changes release_repo
    changes=$(git -C "$repo" status --porcelain)
    [[ -z "$changes" ]] || fail 'Commit or save the checkout changes before updating.'
    release_repo=$(git -C "$repo" config --local --get my-herdr-mod.release-repo || :)
    if [[ -n "$release_repo" ]]; then
        [[ "$release_repo" = "$(git -C "$repo" config --local --get remote.origin.url)" ]] || fail 'The published release source has changed.'
        GIT_TERMINAL_PROMPT=0 git -C "$repo" fetch --quiet --no-tags origin "$update_revision"
    else
        GIT_TERMINAL_PROMPT=0 git -C "$repo" fetch --quiet --no-tags
        git -C "$repo" merge-base --is-ancestor "$update_revision" '@{upstream}' || fail 'The approved revision is no longer on the tracked branch.'
    fi
    git -C "$repo" merge-base --is-ancestor HEAD "$update_revision" || fail 'The approved revision cannot fast-forward this checkout.'
    git -C "$repo" merge --ff-only "$update_revision"
    /bin/bash "$repo/deploy.sh" --home "$target" sync
)

deploy() (
    local operation=$1 manifest desired kind lock active='' migrating=no
    if [[ "$operation" = status || "$operation" = uninstall || "$operation" = disable-hooks ]]; then
        if [[ ! -e "$target/$state_name" && ! -L "$target/$state_name" &&
              ! -e "$target/$previous_state_name" && ! -L "$target/$previous_state_name" &&
              ! -e "$target/$legacy_state_name" && ! -L "$target/$legacy_state_name" ]]; then
            printf 'The workspace is not installed by this project.\n'; return
        fi
    fi
    mkdir -p -- "$target"
    target=$(cd -P -- "$target" && pwd)
    [[ "$target" != "$repo" ]] || fail 'Use a Herdr app home separate from this Git checkout.'
    state=$target/$state_name
    kind=$(path_kind "$state")
    if [[ -z "$kind" ]]; then
        kind=$(path_kind "$target/$previous_state_name")
        if [[ -n "$kind" ]]; then
            state=$target/$previous_state_name
            entries=("${previous_entries[@]}" "${current_entries[@]}")
            migrating=yes
        else
            kind=$(path_kind "$target/$legacy_state_name")
        fi
        if [[ "$migrating" = no && -n "$kind" ]]; then
            state=$target/$legacy_state_name
            # Keep the original indices for interrupted upgrades from either older layout.
            entries=("${legacy_entries[@]}" "${previous_entries[@]}" "${current_entries[@]}")
            migrating=yes
        fi
    fi
    ensure_directory "$state"
    lock=$state/lock
    kind=$(path_kind "$lock")
    [[ -z "$kind" || "$kind" = file ]] || fail "Invalid lock file: $lock"
    exec 9>>"$lock"
    take_lock 9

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
        uninstall)
            active=$(saved_layout)
            if [[ "$active" = "$layout" || "$active" = "$previous_prefix" || "$active" = "$legacy_layout" ]]; then
                select_layout main
            fi
            configure_agent_hooks "$target" "$state" no
            desired='{}'
            ;;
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
    if [[ "$migrating" = yes && "$operation" != uninstall && -f "$state/agent-hooks.json" ]]; then
        configure_agent_hooks "$target" "$state" yes check
    fi
    if [[ "$migrating" = yes && "$operation" = sync ]]; then active=$(saved_layout); fi
    apply_deployment "$manifest" "$desired"
    if [[ "$operation" = uninstall ]]; then
        rm -f -- "$state/update-source.json" "$state/update-status.json"
        printf '%s is unplugged from %s\n' "$layout" "$target"
    else
        if [[ -f "$state/agent-hooks.json" ]]; then configure_agent_hooks "$target" "$state" yes; fi
        if [[ "$migrating" = yes ]]; then
            if [[ "$state" = "$target/$previous_state_name" || -n $(manifest_value "$manifest" "layouts/$previous_prefix.json") ]]; then
                migrate_presentation "$previous_prefix" "$previous_prefix"
            else
                migrate_presentation "$legacy_prefix" "$legacy_layout"
            fi
            [[ ! -e "$target/$state_name" && ! -L "$target/$state_name" ]] || fail "Deployment state already exists: $target/$state_name"
            mv -- "$state" "$target/$state_name"
        fi
        record_update_source
        printf '%s is ready in %s\n' "$layout" "$target"
        if [[ "$operation" = install || "$active" = "$previous_prefix" || "$active" = "$legacy_layout" ]]; then
            select_layout "$layout"
        fi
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
if [[ $# -eq 4 && "$1" = update && "$2" = --background && "$3" = --revision ]]; then
    nohup /bin/bash "$repo/deploy.sh" --home "$target" update --revision "$4" </dev/null >/dev/null 2>&1 &
    exit
fi
if [[ $# -eq 2 && "$1" = uninstall && "$2" = --background ]]; then
    nohup /bin/bash "$repo/deploy.sh" --home "$target" uninstall </dev/null >/dev/null 2>&1 &
    exit
fi
if [[ $# -eq 3 && "$1" = update && "$2" = --revision ]]; then
    apply_approved_update "$3"
    exit
fi
[[ $# -eq 1 ]] || fail 'Usage: bash deploy.sh [--home PATH] {install|sync|update|status|uninstall|enable-hooks|disable-hooks}'
case "$1" in
    install|sync|status|uninstall|enable-hooks|disable-hooks) deploy "$1" ;;
    update)
        if [[ -n "$(git -C "$repo" config --local --get my-herdr-mod.release-repo || :)" ]]; then
            fail 'Use the Herdr update prompt or run the installer from the latest GitHub Release.'
        fi
        deploy update
        git -C "$repo" pull --ff-only
        exec /bin/bash "$repo/deploy.sh" --home "$target" sync
        ;;
    *) fail "Unknown command: $1" ;;
esac
