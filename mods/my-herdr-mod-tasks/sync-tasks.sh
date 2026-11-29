#!/bin/bash
# Agent hook for Bash. Its only stdout is the provider's response JSON.

task_hc() {
    local bin
    bin=$(command -v hc) || bin="$HOME/.local/bin/hc"
    if command -v timeout >/dev/null; then timeout 3 "$bin" "$@"; else "$bin" "$@"; fi
}

task_labels() {
    task_hc get --json -- "$HC_TERMINAL_ID" | "$jq_bin" -c '(.terminal // .).labels // {}'
}

task_hook_context() {
    local context tool
    context='For multi-step work, keep a concise task list up to date as you work. Include relevant completed tasks, and skip the list for simple requests.'
    if [[ "$1" = agy ]]; then
        "$jq_bin" -cn --arg context "$context" --arg file "$2" '{injectSteps: [{systemMessage: {systemMessage:
            ($context + " Store the full list at " + ($file | @json) + " as a JSON array of {title, status} objects. Use pending, in_progress, or completed for status. Rewrite the file when the tasks change, using the file-writing tool with IsArtifact=false. Use [] to clear an obsolete list. Herdr reads the file automatically.")}}]}'
    else
        if [[ "$1" = codex ]]; then tool=update_plan; else tool='your native task tools'; fi
        "$jq_bin" -cn --arg context "$context Use $tool. Herdr syncs it automatically." \
            '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $context}}'
    fi
}

run_task_hook() {
    local agent=$1 event=$2 data session file target tasks labels directory
    data=$("$jq_bin" -cse 'select(length == 1) | .[0] | objects | select(.agent_id | not)' ) || return 1
    case "$agent" in
        agy)
            session=$("$jq_bin" -r '.conversationId | strings' <<< "$data")
            directory=$("$jq_bin" -r '.artifactDirectoryPath | strings' <<< "$data")
            [[ "$directory" = /* ]] || return 1
            file=${directory%/}/herdr-tasks.json
            ;;
        codex|claude) session=$("$jq_bin" -r '.session_id | strings' <<< "$data"); file='' ;;
        *) return 1 ;;
    esac
    valid_task_session "$session" || return 1

    if [[ "$event" = resume ]]; then
        "$jq_bin" -e '.invocationNum == 0' <<< "$data" >/dev/null || return 1
        labels=$(task_labels)
        [[ $("$jq_bin" -r '."herdr.tasks.session" // ""' <<< "$labels") != "$session" ]] || return 1
        event=start
    fi

    case "$agent" in
        codex)
            if [[ "$event" = update ]]; then
                tasks=$("$jq_bin" -c '.tool_input.plan' <<< "$data" | task_rows)
            else
                target=$("$jq_bin" -r '.transcript_path | strings' <<< "$data")
                tasks=$(codex_task_plan "$target")
            fi
            ;;
        claude)
            tasks=null
            if [[ "$event" = update ]] && "$jq_bin" -e '.tool_name == "TodoWrite"' <<< "$data" >/dev/null; then
                tasks=$("$jq_bin" -c '.tool_input.todos' <<< "$data" | task_rows)
            fi
            if [[ "$tasks" = null ]]; then tasks=$(claude_task_rows "$session"); fi
            ;;
        agy)
            if [[ "$event" = update ]]; then
                target=$("$jq_bin" -r 'select(.error == null or .error == "") | .toolCall.args.TargetFile | strings' <<< "$data")
                [[ "$target" = "$file" ]] || return 1
            fi
            tasks=$(read_task_json "$file" | task_rows)
            ;;
    esac
    if [[ "$event" = start ]]; then
        if [[ "$tasks" = null ]]; then
            if [[ "$agent" = agy ]]; then tasks='[]'; else tasks=''; fi
        fi
        task_hc label -- "$HC_TERMINAL_ID" "herdr.tasks.session=$session" "herdr.tasks=$tasks" >/dev/null || :
        task_hook_context "$agent" "$file"
        return
    fi
    if [[ -n "$tasks" && "$tasks" != null ]]; then
        labels=$(task_labels)
        if "$jq_bin" -e --arg session "$session" --arg tasks "$tasks" \
            '."herdr.tasks.session" == $session and ."herdr.tasks" != $tasks' <<< "$labels" >/dev/null; then
            task_hc label -- "$HC_TERMINAL_ID" "herdr.tasks=$tasks" >/dev/null || :
        fi
    fi
}

if [[ -n "${HC_TERMINAL_ID:-}" ]]; then
    result=$(
        . "${BASH_SOURCE[0]%/*}/read-tasks.sh" || exit 1
        run_task_hook "${1:-}" "${2:-}"
    2>/dev/null)
fi
if [[ -n "${result:-}" ]]; then printf '%s\n' "$result"; else printf '{}\n'; fi
