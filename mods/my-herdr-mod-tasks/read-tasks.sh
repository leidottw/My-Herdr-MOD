#!/bin/bash
# Read a Codex or Claude task snapshot on the machine running the agent.
# This file can also be sourced by the lifecycle hooks.

find_task_jq() {
    command -v jq && return
    local candidate
    for candidate in /usr/bin/jq /opt/homebrew/bin/jq /usr/local/bin/jq; do
        if [[ -x "$candidate" ]]; then printf '%s\n' "$candidate"; return; fi
    done
    return 1
}

jq_bin=$(find_task_jq) || { echo 'Tasks requires jq.' >&2; return 1 2>/dev/null || exit 1; }

task_rows_filter='
    if type != "array" then null
    else length as $count
    | [ .[] | objects
        | ([.step, .subject, .content, .title] | map(select(type == "string" and length > 0)) | first) as $title
        | (.status | if . == "inProgress" then "in_progress"
                     elif . == "done" or . == "skipped" then "completed"
                     elif . == "failed" then "pending"
                     else . end) as $status
        | select($title != null and ($status == "pending" or $status == "in_progress" or $status == "completed"))
        | ($title | gsub("^\\s+|\\s+$"; "")) as $trimmed
        | select($trimmed != "")
        | {title: $trimmed[:1000], status: $status} ]
    | if length == 0 and $count > 0 then null else . end
    end'

task_rows() { "$jq_bin" -c "$task_rows_filter"; }

task_hc() {
    local bin
    bin=$(command -v hc) || bin="$HOME/.local/bin/hc"
    if command -v timeout >/dev/null; then timeout 3 "$bin" "$@"; else "$bin" "$@"; fi
}

read_task_json() {
    if [[ -f "$1" ]]; then
        "$jq_bin" -cs 'if length == 1 then .[0] else null end' "$1" 2>/dev/null && return
    fi
    printf 'null\n'
}

valid_task_session() {
    [[ "$1" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]]
}

task_result() { "$jq_bin" -cn --arg source "$1" --argjson tasks "$2" '{source: $source, tasks: $tasks}'; }

task_process_tree() {
    [[ "$1" =~ ^[1-9][0-9]*$ && "$1" != 1 ]] || return 0
    ps -A -o pid=,ppid= 2>/dev/null | awk -v root="$1" '
        { children[$2] = children[$2] " " $1 }
        END {
            queue[1] = root; last = 1
            for (i = 1; i <= last && i <= 64; i++) {
                print queue[i]
                n = split(children[queue[i]], ids)
                for (j = 1; j <= n && last < 64; j++) queue[++last] = ids[j]
            }
        }'
}

list_open_fds() (
    local pids=$1 pid fd csv
    [[ -n "$pids" ]] || return 0
    if [[ -d /proc/self/fd ]]; then
        shopt -s nullglob
        while IFS= read -r pid; do
            for fd in /proc/"$pid"/fd/*; do readlink "$fd" 2>/dev/null || :; done
        done <<< "$pids"
    else
        csv=${pids//$'\n'/,}
        if [[ -x /usr/sbin/lsof ]]; then
            /usr/sbin/lsof -nP -a -p "$csv" -Fn 2>/dev/null | sed -n 's/^n\//\//p'
        elif command -v lsof >/dev/null; then
            lsof -nP -a -p "$csv" -Fn 2>/dev/null | sed -n 's/^n\//\//p'
        fi
    fi
)

open_task_sessions() (
    local pids=$1 prefix=$2 item
    list_open_fds "$pids" | while IFS= read -r item; do
        if [[ "$item" = /* && "${item##*/}" = "$prefix"*.jsonl && -f "$item" ]]; then printf '%s\n' "$item"; fi
    done | LC_ALL=C sort -u
)

codex_task_plan() {
    if [[ ! -r "$1" || ! -f "$1" ]]; then printf 'null\n'; return; fi
    tail -c 8388608 "$1" 2>/dev/null | "$jq_bin" -Rnc "
        def rows: $task_rows_filter;
        reduce (inputs | select(contains(\"plan\")) | fromjson? | .payload? | objects) as \$p (null;
            (if \$p.type == \"plan_update\" or \$p.type == \"planUpdate\" then \$p.plan
             elif \$p.type == \"function_call\" and \$p.name == \"update_plan\" then
                (try (\$p.arguments | fromjson | .plan) catch null)
             else null end | rows) as \$tasks
            | if \$tasks == null then . else \$tasks end)"
}

claude_task_rows() (
    local config=${CLAUDE_CONFIG_DIR:-"$HOME/.claude"} session=$1 list_id=${CLAUDE_CODE_TASK_LIST_ID:-} dir='' file
    if [[ -n "$list_id" && -d "$config/tasks/$list_id" ]]; then dir=$config/tasks/$list_id
    elif [[ -d "$config/tasks/$session" ]]; then dir=$config/tasks/$session
    fi
    if [[ -n "$dir" ]]; then
        shopt -s nullglob
        for file in "$dir"/[0-9]*.json; do printf '%s\n' "${file##*/}"; done |
            LC_ALL=C sort -n | while IFS= read -r file; do read_task_json "$dir/$file"; done |
            "$jq_bin" -cs "$task_rows_filter"
    else
        read_task_json "$config/todos/$session-agent-$session.json" | task_rows
    fi
)

task_snapshot() (
    local context=$1 agent session pids matches pid path name config explicit
    local files=()
    shopt -s nullglob
    agent=$("$jq_bin" -r '.app // ""' <<< "$context") || return
    session=$("$jq_bin" -r '.session | strings' <<< "$context") || return
    if ! valid_task_session "$session"; then
        explicit=$("$jq_bin" -r '(.argv // []) as $a | range(0; $a|length) as $i
            | $a[$i] | strings | split("=") as $p
            | select($p[0] == "resume" or $p[0] == "--resume" or $p[0] == "-r" or $p[0] == "--session-id")
            | ($p[1] // $a[$i+1]) | strings' <<< "$context") || return
        session=''
        while IFS= read -r name; do
            if valid_task_session "$name"; then session=$name; break; fi
        done <<< "$explicit"
    fi
    if [[ -z "$session" ]]; then
        pid=$("$jq_bin" -r '.pid | numbers' <<< "$context") || return
        pids=$(task_process_tree "$pid")
    fi

    case "$agent" in
        codex)
            config=${CODEX_HOME:-"$HOME/.codex"}
            if [[ -n "$session" ]]; then
                files=("$config"/sessions/*/*/*/rollout-*-"$session".jsonl)
            else
                while IFS= read -r path; do
                    name=${path##*/}; name=${name%.jsonl}
                    if [[ "$path" = */sessions/* && ${#name} -ge 36 ]] && valid_task_session "${name: -36}"; then
                        files+=("$path")
                    fi
                done < <(open_task_sessions "$pids" rollout-)
                if [[ ${#files[@]} -eq 0 ]]; then
                    while IFS= read -r path; do
                        if [[ "$path" = */thread-writer-locks/*.lock ]]; then
                            name=${path##*/}; name=${name%.lock}
                            if valid_task_session "$name"; then
                                files+=("$config"/sessions/*/*/*/rollout-*-"$name".jsonl)
                            fi
                        fi
                    done < <(list_open_fds "$pids" | LC_ALL=C sort -u)
                fi
            fi
            if [[ ${#files[@]} -ne 1 ]]; then task_result unlinked null; return; fi
            task_result Codex "$(codex_task_plan "${files[0]}")"
            ;;
        claude)
            config=${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}
            if [[ -z "$session" ]]; then
                matches=$(
                    while IFS= read -r pid; do
                        read_task_json "$config/sessions/$pid.json" | "$jq_bin" -r '.sessionId | strings'
                    done <<< "$pids"
                )
                session=$(while IFS= read -r name; do if valid_task_session "$name"; then printf '%s\n' "$name"; fi; done <<< "$matches" | LC_ALL=C sort -u)
                if [[ -z "$session" ]]; then
                    session=$(while IFS= read -r path; do
                        name=${path##*/}; name=${name%.jsonl}
                        if [[ "$path" = */projects/* ]] && valid_task_session "$name"; then printf '%s\n' "$name"; fi
                    done < <(open_task_sessions "$pids" '') | LC_ALL=C sort -u)
                fi
                if ! valid_task_session "$session"; then task_result unlinked null; return; fi
            fi
            task_result 'Claude Code' "$(claude_task_rows "$session")"
            ;;
        *) task_result unsupported null ;;
    esac
)

if [[ -z "${BASH_SOURCE[0]:-}" || "${BASH_SOURCE[0]}" = "$0" ]]; then
    task_snapshot "${1:-}"
fi
