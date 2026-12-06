#!/usr/bin/env bash
# mandible request check: Check whether a branch is independent from the request queue, what its merge decides for the issues it lands, and whether its request would wait for approval.
#
# Without --target, Mandible chooses the target as a request would: the work
# unit's parent branch, else the repository's merge base. --approval asks as
# `mandible request merge --approval` would. --narrative checks that every
# `:::change` directive in that file shows a change of the branch, as
# `mandible request merge --narrative` requires.
#
# Usage: {{command request.check}}

source "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd -P)/command-syntax.sh"

set -euo pipefail

GIT_ENV_HELPER="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}/git-env.sh"
source "$GIT_ENV_HELPER"

API_HELPER="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}/api.sh"
source "$API_HELPER"

branch=""
repo=""
target_override=""
cwd_override=""
json=0
approval_required=0
narrative_file=""
ISSUE_CLOSURES=()
KEEPS_OPEN=()

usage() {
  mandible_command_help request check
}

binding=$(mandible_bind_main_arguments "request.check" '{"branch":[{"option":"branch"},{"position":0}],"repo":{"option":"repo"},"target_override":{"option":["target","base"]},"cwd_override":{"option":"cwd"},"ISSUE_CLOSURES":{"option":["closes-issue","close-issue"],"array":true},"KEEPS_OPEN":{"option":"keeps-open","array":true},"json":{"option":"json","constant":"1"},"approval_required":{"option":"approval","constant":"1"},"narrative_file":{"option":"narrative"}}' "$@") || exit $?
eval "$binding"
# The daemon resolves a relative path against its own working directory.
[[ -z "$cwd_override" ]] || cwd_override=$(api_resolve_user_path "$cwd_override")

if [[ -n "$narrative_file" ]] && { [[ ! -f "$narrative_file" || ! -s "$narrative_file" ]] ||
  ! iconv -f UTF-8 -t UTF-8 < "$narrative_file" > /dev/null; }; then
  echo "Error: --narrative requires a nonempty UTF-8 file" >&2
  exit 2
fi

if [[ -z "$branch" ]]; then
  branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)
fi
if [[ -z "$branch" || "$branch" == "HEAD" ]]; then
  echo "Error: could not determine branch; pass --branch." >&2
  exit 2
fi

base_branch="$target_override"
if [[ -n "$cwd_override" ]]; then
  target_cwd="$cwd_override"
elif [[ -n "$repo" ]]; then
  target_cwd=""
elif [[ -n "$base_branch" ]]; then
  target_cwd=$(branch_worktree "$base_branch") || target_cwd=""
  if [[ -z "$target_cwd" ]]; then
    echo "Error: cannot find worktree for target branch '${base_branch}'" >&2
    exit 1
  fi
else
  target_cwd=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
fi

if [[ -z "$repo" ]]; then
  repo=$(basename "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)")" 2>/dev/null) || repo=""
fi

actions_json='[]'
for close in ${ISSUE_CLOSURES[@]+"${ISSUE_CLOSURES[@]}"}; do
  actions_json=$(jq -c --arg issue "$close" '. + [{kind: "issue_close", target_issue_ref: $issue, payload: {}}]' <<<"$actions_json")
done
for keep in ${KEEPS_OPEN[@]+"${KEEPS_OPEN[@]}"}; do
  keep_issue="${keep%%=*}"
  keep_remainder="${keep#*=}"
  if [[ "$keep_issue" == "$keep" || -z "${keep_issue//[[:space:]]/}" || -z "${keep_remainder//[[:space:]]/}" ]]; then
    echo "Error: --keeps-open must be <id>=<what remains>, with both parts non-empty" >&2
    exit 2
  fi
  actions_json=$(jq -c --arg issue "$keep_issue" --arg remainder "$keep_remainder" \
    '. + [{kind: "issue_keep_open", target_issue_ref: $issue, payload: {remainder: $remainder}}]' <<<"$actions_json")
done

payload=$(jq -nc \
  --argjson actions "$actions_json" \
  --arg repo "$repo" \
  --arg base_branch "$base_branch" \
  --arg head_branch "$branch" \
  --arg cwd "$target_cwd" \
  --arg approval_required "$approval_required" \
  --rawfile narrative "${narrative_file:-/dev/null}" \
  '{
    repo: (if $repo == "" then null else $repo end),
    base_branch: (if $base_branch == "" then null else $base_branch end),
    head_branch: $head_branch,
    cwd: (if $cwd == "" then null else $cwd end),
    actions: $actions
  } + (if $approval_required == "1" then {approval_required: true} else {} end)
    + (if $narrative == "" then {} else {narrative: $narrative} end)')

response=$(api_send POST "/api/requests/check" "$payload") || {
  echo "Error: could not reach Mandible daemon at ${MANDIBLE_BASE}." >&2
  exit 1
}

# Issue 2c30125 — what submission would decide for every issue the branch lands.
accounting_refused=$(printf '%s' "$response" | jq -r 'if .issue_accounting_refusal then "1" else "0" end')
narrative_refused=$(printf '%s' "$response" | jq -r 'if (.narrative_problems // []) | length > 0 then "1" else "0" end')
if [[ "$json" == "1" ]]; then
  printf '%s\n' "$response"
  status=$(printf '%s' "$response" | jq -r '.check.status // "unknown"')
  [[ "$status" == "clean" && "$accounting_refused" == "0" && "$narrative_refused" == "0" ]]
  exit $?
fi

printf '%s' "$response" | jq -r -L "$MANDIBLE_COMMAND_SYNTAX_DIR" '
  include "issue-accounting";
  .issue_accounting // empty
  | (.closing[] | "Closing: \(.issue) \(.title)"),
    (conditional[] | "Closes when released: \(.issue) \(.title), held by \(holds)"),
    (.kept_open[] | "Kept open: \(.issue) \(.title): \(.remainder)"),
    (held_open[] | "Held: \(.issue) \(.title) by \(holds)")
'
if [[ "$accounting_refused" == "1" ]]; then
  printf '%s' "$response" | jq -r '.issue_accounting_refusal.message' >&2
fi
printf '%s' "$response" | jq -r '.narrative_problems // [] | .[]' >&2
printf '%s' "$response" | jq -r '
  if .gated == true then "Approval: required (into \(.check.base_branch))"
  elif .gated == false then "Approval: none; the merge into \(.check.base_branch) lands at submission"
  else empty end'

status=$(printf '%s' "$response" | jq -r '.check.status // "unknown"')
checked=$(printf '%s' "$response" | jq -r '.check.checked_requests // 0')
case "$status" in
  clean)
    printf 'Request check: clean (%s pending request(s) checked)\n' "$checked"
    blocker=$(printf '%s' "$response" | jq -r '.check.publication_blocker.message // empty')
    if [[ -n "$blocker" ]]; then
      printf 'Publication blocked: %s\n' "$blocker"
    fi
    [[ "$accounting_refused" == "0" && "$narrative_refused" == "0" ]]
    exit $?
    ;;
  conflict)
    printf 'Request check: conflict\n' >&2
    printf '%s\n' "$response" | jq -r '
      .check.conflicts[]
      | "- " + .scope + ": " + (.request_id // "target") + " " + (.head_branch // "") +
        (if (.files | length) > 0 then " [" + (.files | join(", ")) + "]" else "" end)
    ' >&2
    exit 1
    ;;
  stale_request)
    # Issue fbf2a58 — a queued request references a head branch that no longer
    # exists. This is NOT a merge conflict and NOT a dirty worktree: the queue
    # holds a stale row (its branch was already merged and torn down, or
    # deleted). Surface the remediation, not a conflict/dirty-state banner.
    printf 'Request check: stale queue request(s) — not a conflict\n' >&2
    printf '%s\n' "$response" | jq -r '
      .check.stale_requests[]?
      | "- " + .message
    ' >&2
    printf 'Remediation: reconcile the request queue (already-merged requests self-resolve at daemon startup and periodically), or have the exact requester withdraw or replace the stale pending request, then recheck.\n' >&2
    exit 1
    ;;
  error)
    reason=$(printf '%s' "$response" | jq -r '.check.reason // "unknown"')
    printf 'Request check: error: %s\n' "$reason" >&2
    exit 1
    ;;
  *)
    reason=$(printf '%s' "$response" | jq -r '.check.reason // "unknown"')
    printf 'Request check: unknown: %s\n' "$reason" >&2
    exit 1
    ;;
esac
