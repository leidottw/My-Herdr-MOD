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
    local context
    case "$1" in
        agy)
            context='IMPORTANT: The user tracks your progress in Herdr'\''s Tasks sidebar. For any work taking 2 or more steps, always keep a concise checklist up to date using update_steps as you start and finish each step (include completed steps). Herdr syncs update_steps automatically. Skip only for trivial single-step replies.'
            "$jq_bin" -cn --arg context "$context" '{injectSteps: [{systemMessage: {systemMessage: $context}}]}'
            ;;
        codex)
            context='IMPORTANT: The user tracks your progress in Herdr'\''s Tasks sidebar. For any work taking 2 or more steps, always maintain your plan using update_plan as you start and finish each step (include completed steps). Herdr syncs update_plan automatically. Skip only for trivial single-step replies.'
            "$jq_bin" -cn --arg context "$context" '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $context}}'
            ;;
        claude)
            context='IMPORTANT: The user tracks your progress in Herdr'\''s Tasks sidebar. For any work taking 2 or more steps, always create and maintain your task list using TaskCreate and TaskUpdate (or TodoWrite) as you start and finish each step (include completed steps). Herdr syncs those tools automatically. Skip only for trivial single-step replies.'
            "$jq_bin" -cn --arg context "$context" '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $context}}'
            ;;
    esac
}

claude_task_fallback() {
    local data=$1 labels=$2
    "$jq_bin" -cn --argjson data "$data" --argjson labels "$labels" '
        ($labels."herdr.tasks" // "" | if . == "" then [] else (try fromjson catch []) end | if type == "array" then . else [] end) as $current
        | ($data.tool_name // "") as $tool
        | ($data.tool_input // {}) as $input
        | if $tool == "TaskCreate" then
            (($input.subject // $input.title // "") | if type == "string" then gsub("^\\s+|\\s+$"; "") else "" end) as $title
            | ($input.status // "pending" | if type == "string" and length > 0 then . else "pending" end) as $status
            | if $title == "" then null
              elif any($current[]; .title == $title) then $current
              else $current + [{title: $title, status: $status}] end
          elif $tool == "TaskUpdate" then
            (($input.subject // "") | if type == "string" then gsub("^\\s+|\\s+$"; "") else "" end) as $subject
            | (($input.status // "") | if type == "string" then . else "" end) as $status
            | (($input.taskId // null) | if type == "number" then floor elif type == "string" then (try tonumber catch 0 | floor) else 0 end) as $num
            | (if $num >= 1 and $num <= ($current | length) then ($num - 1)
               elif $subject != "" then ([$current | to_entries[] | select(.value.title == $subject) | .key] | first // -1)
               else -1 end) as $idx
            | if $idx < 0 then null
              elif $status == "deleted" then ($current | del(.[$idx]))
              else ($current | .[$idx] |= (
                  (if $subject != "" then .title = $subject else . end)
                  | (if $status != "" then .status = $status else . end)
              )) end
          else null end' | task_rows
}

run_task_hook() {
    local agent=$1 event=$2 data session file target tasks labels='' directory bound
    data=$("$jq_bin" -cse 'select(length == 1) | .[0] | objects | select((.agent_id // "") == "")' ) || return 1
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
            if [[ "$event" = update && "$tasks" = null ]] && \
                "$jq_bin" -e '.tool_name == "TaskCreate" or .tool_name == "TaskUpdate"' <<< "$data" >/dev/null; then
                labels=${labels:-$(task_labels)}
                tasks=$(claude_task_fallback "$data" "$labels")
            fi
            ;;
        agy)
            if [[ "$event" = update ]]; then
                if "$jq_bin" -e '(.error // "") != ""' <<< "$data" >/dev/null; then return 1; fi
                if "$jq_bin" -e '.toolCall.name == "update_steps"' <<< "$data" >/dev/null; then
                    tasks=$("$jq_bin" -c '.toolCall.args.steps' <<< "$data" | task_rows)
                else
                    target=$("$jq_bin" -r '(.toolCall.args.Path // .toolCall.args.TargetFile) | strings' <<< "$data")
                    [[ "$target" = "$file" ]] || return 1
                    tasks=$(read_task_json "$file" | task_rows)
                fi
            else
                tasks=$(read_task_json "$file" | task_rows)
            fi
            ;;
    esac
    if [[ "$event" = start ]]; then
        if [[ "$tasks" = null ]]; then
            if [[ "$agent" = agy ]]; then tasks='[]'; else tasks=''; fi
        fi
        task_hc label -- "$HC_TERMINAL_ID" "herdr.tasks.session=$session" "herdr.tasks=$tasks" >/dev/null || :
        task_hook_context "$agent"
        return
    fi
    if [[ -n "$tasks" && "$tasks" != null ]]; then
        labels=${labels:-$(task_labels)}
        bound=$("$jq_bin" -r '."herdr.tasks.session" // ""' <<< "$labels")
        if [[ -z "$bound" ]]; then
            task_hc label -- "$HC_TERMINAL_ID" "herdr.tasks.session=$session" "herdr.tasks=$tasks" >/dev/null || :
        elif [[ "$bound" = "$session" ]] && \
             "$jq_bin" -e --arg tasks "$tasks" '."herdr.tasks" != $tasks' <<< "$labels" >/dev/null; then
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
