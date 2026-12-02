#!/bin/bash
# Publish this terminal's task list for agents without a built-in task tool.
# Reads a JSON array of {title, status} from stdin.

. "${BASH_SOURCE[0]%/*}/read-tasks.sh" || exit 1
[[ -n "${HC_TERMINAL_ID:-}" ]] || { echo 'HC_TERMINAL_ID is not set; run this inside a Herdr terminal.' >&2; exit 1; }
tasks=$("$jq_bin" -cs 'if length == 1 then .[0] else null end' 2>/dev/null | task_rows)
if [[ -z "$tasks" || "$tasks" = null ]]; then
    echo 'Expected a JSON array on stdin, e.g. [{"title":"Fix bug","status":"in_progress"}]; status is pending, in_progress, or completed.' >&2
    exit 1
fi
task_hc label -- "$HC_TERMINAL_ID" "herdr.tasks=$tasks" >/dev/null || { echo 'hc label failed.' >&2; exit 1; }
echo "Herdr Tasks updated ($("$jq_bin" length <<< "$tasks") tasks)."
