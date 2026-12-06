# Sourced by deploy.sh with the deployment lock held.

config_object() {
    local path=$1
    if [[ -f "$path" ]]; then
        "$jq_bin" -cse 'if length == 1 and (.[0] | type == "object") then .[0] else error("Expected a JSON object") end' "$path"
    elif [[ -e "$path" || -L "$path" ]]; then
        fail "Expected a JSON file: $path"
    else
        printf '{}\n'
    fi
}

write_config() (
    local file=$1 json=$2 temp
    mkdir -p "${file%/*}" || exit 1
    temp=$(mktemp "${file}.tmp.XXXXXXXX") || exit 1
    trap 'rm -f -- "$temp"' EXIT
    if [[ -f "$file" ]]; then cp -p -- "$file" "$temp" || exit 1; fi
    "$jq_bin" . <<< "$json" > "$temp" || exit 1
    mv -f -- "$temp" "$file"
)

hook_config_path() {
    local path=$1 link count=0
    if [[ "$path" != /* ]]; then path=$PWD/$path; fi
    while [[ -L "$path" ]]; do
        if (( count >= 40 )); then fail "Too many symbolic links: $1"; fi
        (( count += 1 ))
        link=$(readlink "$path") || return 1
        if [[ "$link" = /* ]]; then path=$link; else path=${path%/*}/$link; fi
    done
    printf '%s\n' "$path"
}

agent_hook_rules() {
    local app=$1 script=$2
    "$jq_bin" -cn --arg app "$app" --arg script "$script" '
        def handler($event):
            {type: "command", timeout: 10, command: (["/bin/bash", $script, $app, $event] | @sh)};
        if $app == "agy" then
            {SessionStart: [handler("start")], PreInvocation: [handler("resume")],
             PostToolUse: [{matcher: "^(update_steps|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$", hooks: [handler("update")]}],
             Stop: [handler("stop")]}
        else
            {SessionStart: {hooks: [handler("start")]},
             PostToolUse: {matcher: (if $app == "codex" then "^update_plan$" else "^(TodoWrite|TaskCreate|TaskUpdate)$" end),
                           hooks: [handler("update")]}}
            # Ensures built-in task tools remain exposed on newer Claude Code models.
            + if $app == "claude" then {env: {CLAUDE_CODE_ENABLE_TODO_TOOLS: "1"}} else {} end
        end'
}

adjust_agent_settings() {
    local app=$1 before=$2 after=$3 config=$4
    "$jq_bin" -ce --arg app "$app" --arg name "$layout-tasks" --arg legacy "$legacy_prefix-herdr-tasks" \
        --arg previous "herdr-$previous_prefix-tasks" \
        --argjson before "$before" --argjson after "$after" '
        if $app == "agy" then
            . as $config | .[$name] as $existing | [$legacy, $previous] as $former
            | [$former[] | select($config[.] != null and $config[.] == $before)] as $managed
            | if $before != null and $existing == null and $managed == [] and any($former[]; $config[.] != null)
              then error("The previous agy hook group has local changes") else . end
            | delpaths($managed | map([.]))
            | if $existing != null and $existing != $before and $existing != $after then error("The managed agy hook group has local changes")
              elif $after == null then del(.[$name]) else .[$name] = $after end
        else
             (if has("hooks") then .hooks else {} end) as $original
             | if ($original | type) != "object" then error("Expected a hooks object") else .hooks = $original end
             | reduce ((($before // {}) + ($after // {})) | keys[] | select(. != "allow" and . != "env")) as $event (. ;
                 (if .hooks | has($event) then .hooks[$event] else [] end) as $groups
                 | if ($groups | type) != "array" then error("Expected a list of " + $event + " hooks") else . end
                 | ($groups | map(select(($before[$event] == null or . != $before[$event]) and
                                         ($after[$event] == null or . != $after[$event])))) as $remaining
                 | (if $after[$event] == null then $remaining else $remaining + [$after[$event]] end) as $newGroups
                 | if $newGroups == [] then del(.hooks[$event]) else .hooks[$event] = $newGroups end)
             | if .hooks == {} then del(.hooks) else . end
             | ($before.allow // null) as $oldAllow | ($after.allow // null) as $newAllow
             | if $oldAllow == null and $newAllow == null then . else
                 (if has("permissions") then .permissions else {} end) as $permissions
                 | if ($permissions | type) != "object" or (($permissions.allow // []) | type) != "array"
                   then error("Expected a permissions.allow list") else . end
                 | (($permissions.allow // []) | map(select(. != $oldAllow and . != $newAllow))
                    + (if $newAllow == null then [] else [$newAllow] end)) as $allow
                 | .permissions = ($permissions | if $allow == [] then del(.allow) else .allow = $allow end)
                 | if .permissions == {} then del(.permissions) else . end
               end
             | ($before.env // null) as $oldEnv | ($after.env // null) as $newEnv
             | if $oldEnv == null and $newEnv == null then . else
                 (if has("env") then .env else {} end) as $env
                 | if ($env | type) != "object" then error("Expected an env object") else . end
                 | (reduce ((($oldEnv // {}) + ($newEnv // {})) | keys[]) as $key ($env;
                     ($oldEnv[$key] // null) as $oldVal
                     | ($newEnv[$key] // null) as $newVal
                     | if $newVal != null then .[$key] = $newVal
                       elif $oldVal != null and .[$key] == $oldVal then del(.[$key])
                       else . end)) as $nextEnv
                 | if $nextEnv == {} then del(.env) else .env = $nextEnv end
               end
        end' <<< "$config"
}

apply_agent_hook_rules() {
    local before=$1 after=$2 mode=$3 app path original desired old next apps
    apps=$("$jq_bin" -rn --argjson before "$before" --argjson after "$after" '$before + $after | keys[]')
    [[ -n "$apps" ]] || return 0
    while IFS= read -r app; do
        old=$("$jq_bin" -c --arg app "$app" '.[$app].rules' <<< "$before")
        next=$("$jq_bin" -c --arg app "$app" '.[$app].rules' <<< "$after")
        path=$("$jq_bin" -enr --arg app "$app" --argjson before "$before" --argjson after "$after" \
            '($before[$app] // $after[$app]).path | strings | select(length > 0)') || fail "Invalid hook configuration for $app"
        original=$(config_object "$path") || fail "Cannot read $path"
        desired=$(adjust_agent_settings "$app" "$old" "$next" "$original") || fail "Cannot update $path"
        if [[ "$mode" = apply && "$desired" != "$original" ]]; then write_config "$path" "$desired"; fi
    done <<< "$apps"
}

complete_agent_hook_changes() {
    local state=$1 pending plan before after registry
    pending=$state/agent-hooks-pending.json
    registry=$state/agent-hooks.json
    [[ -e "$pending" ]] || return 0
    plan=$(config_object "$pending")
    before=$("$jq_bin" -ce '.before | objects' <<< "$plan")
    after=$("$jq_bin" -ce '.after | objects' <<< "$plan")
    apply_agent_hook_rules "$before" "$after" apply
    if [[ "$after" = '{}' ]]; then rm -f -- "$registry"; else write_config "$registry" "$after"; fi
    rm -f -- "$pending"
}

agent_shell_path=''
agent_shell_path_loaded=no

load_user_shell_path() {
    [[ "$agent_shell_path_loaded" = no ]] || return 0
    agent_shell_path_loaded=yes
    local shell=${SHELL:-} base out='' run_prefix=()
    [[ -n "$shell" && -x "$shell" ]] || return 0
    if command -v timeout >/dev/null 2>&1; then run_prefix=(timeout 3); fi
    base=${shell##*/}
    case "$base" in
        fish)
            out=$("${run_prefix[@]}" "$shell" -lc 'printf "__HERDR_PATH__%s__HERDR_PATH__" (string join : $PATH)' </dev/null 2>/dev/null || :)
            ;;
        zsh|bash|sh)
            out=$("${run_prefix[@]}" "$shell" -lic 'printf "__HERDR_PATH__%s__HERDR_PATH__" "$PATH"' </dev/null 2>/dev/null || :)
            if [[ "$out" != *__HERDR_PATH__*__HERDR_PATH__* ]]; then
                out=$("${run_prefix[@]}" "$shell" -lc 'printf "__HERDR_PATH__%s__HERDR_PATH__" "$PATH"' </dev/null 2>/dev/null || :)
            fi
            ;;
        *) return 0 ;;
    esac
    if [[ "$out" = *__HERDR_PATH__*__HERDR_PATH__* ]]; then
        out=${out#*__HERDR_PATH__}
        agent_shell_path=${out%%__HERDR_PATH__*}
    fi
}

agent_cli_available() {
    local app=$1 candidate
    command -v "$app" >/dev/null 2>&1 && return 0
    for candidate in \
        "$HOME/.local/bin/$app" \
        "$HOME/bin/$app" \
        "$HOME/.bun/bin/$app" \
        "$HOME/.gemini/antigravity-cli/bin/$app" \
        "$HOME/.npm-global/bin/$app" \
        "$HOME/.volta/bin/$app" \
        "$HOME/.asdf/shims/$app" \
        "$HOME/.local/share/mise/shims/$app" \
        "$HOME/.nvm/versions/node"/*/bin/"$app" \
        "$HOME/.fnm/node-versions"/*/installation/bin/"$app"; do
        if [[ -x "$candidate" && ! -d "$candidate" ]]; then
            return 0
        fi
    done
    load_user_shell_path
    [[ -n "$agent_shell_path" ]] && PATH="$agent_shell_path" command -v "$app" >/dev/null 2>&1 && return 0
    return 1
}

configure_agent_hooks() {
    local target=$1 state=$2 enable=$3 mode=${4:-apply} registry before after='{}' app path script rules
    registry=$state/agent-hooks.json
    before=$(config_object "$registry")
    if [[ "$enable" = yes ]]; then
        script=$target/mods/$layout-tasks/sync-tasks.sh
        [[ "$mode" = check || -f "$script" ]] || fail 'Run install or sync before enabling agent hooks.'
        for app in codex claude agy; do
            path=$("$jq_bin" -r --arg app "$app" '.[$app].path // ""' <<< "$before")
            if [[ -z "$path" ]]; then
                agent_cli_available "$app" || continue
                case "$app" in
                    codex) path=${CODEX_HOME:-"$HOME/.codex"}/hooks.json ;;
                    claude) path=${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}/settings.json ;;
                    agy) path=$HOME/.gemini/config/hooks.json ;;
                esac
                path=$(hook_config_path "$path")
            fi
            rules=$(agent_hook_rules "$app" "$script")
            after=$("$jq_bin" -c --arg app "$app" --arg path "$path" --argjson rules "$rules" '.[$app] = {path: $path, rules: $rules}' <<< "$after")
        done
        [[ "$after" != '{}' ]] || fail 'No Codex, Claude Code, or agy CLI found on PATH.'
    fi
    if [[ "$before" = '{}' && "$after" = '{}' ]]; then return; fi

    # Store only owned rules so recovery re-reads unrelated settings from disk.
    apply_agent_hook_rules "$before" "$after" check
    if [[ "$mode" = check ]]; then return; fi
    write_config "$state/agent-hooks-pending.json" \
        "$("$jq_bin" -cn --argjson before "$before" --argjson after "$after" '{$before, $after}')"
    complete_agent_hook_changes "$state"
    if [[ "$enable" = yes ]]; then
        printf 'Tasks hooks enabled for: %s\n' "$("$jq_bin" -r 'keys | join(", ")' <<< "$after")"
    else
        printf 'Tasks hooks disabled.\n'
    fi
}
