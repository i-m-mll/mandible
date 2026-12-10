#!/usr/bin/env bash
# Show one request with its protected-base history audit (issue 117ba80).
set -euo pipefail
source "${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}/api.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd -P)/command-syntax.sh"

usage='Usage: mandible request show <request> [--json]'
request=""
json=0
binding=$(mandible_bind_main_arguments "request.show" '{"request":{"position":0},"json":{"option":"json","constant":"1"}}' "$@") || exit $?
eval "$binding"
[[ -n "$request" ]] || { printf '%s\n' "$usage" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { printf '%s\n' 'Error: jq is required.' >&2; exit 1; }
response=$(api_get "/api/requests/$(urlencode "$request")") || { printf 'Error: could not read request %s.\n' "$request" >&2; exit 1; }
if [[ "$json" == 1 ]]; then
  printf '%s\n' "$response" | jq .
  exit 0
fi
printf '%s\n' "$response" | jq -r '
  def subject: if .kind == "action" then "\(.action) \(.issue)" elif .kind == "finalizer" then .step
    elif .kind == "hook" then .hook_id else .branch end;
  .id[0:8] as $id |
  "\($id) [\(.status)] \(.title)",
  (if .lifecycle_revision != null then "  revision \(.lifecycle_revision)" else empty end),
  (if .status == "failed" then
    "  failed: \(.failure_reason)",
    "  retry: open the request in the Mandible app and choose Retry; it returns to pending for a new approval"
  else empty end),
  ((.execution_attempts // []) as $runs |
    if ($runs | length) > 1 or any($runs[]; .result == "failed") then
      "  executions:",
      ($runs[] | "    revision \(.revision) \(.occurred_at / 1000 | floor | strflocaltime("%Y-%m-%d %H:%M:%S")) \(.result)\(if .exit_code != null then " (exit \(.exit_code))" else "" end)\(if .failure_reason then ": \(.failure_reason)" else "" end)")
    else empty end),
  (.outcome_report.return_cause // empty |
    if .kind == "head_moved" then
      "  returned: head branch \(if .to_sha then "moved from \(.from_sha[0:10]) to \(.to_sha[0:10])" else "deleted at \(.from_sha[0:10])" end)"
    else "  returned with a review: mandible request review show \($id)" end),
  (if .base_branch then "  \(.repo // "?"): \(.head_branch // "?") -> \(.base_branch)" else empty end),
  (if .merge_preflight_base_sha then "  reviewed base \(.merge_preflight_base_sha[0:10])" else empty end),
  (.base_audit as $a |
    if $a == null then empty
    elif $a.status == "clean" then "  base history: clean (\($a.checked_commits) commit(s) since the last Mandible merge)"
    elif $a.status == "no_baseline" then "  base history: not checked (no recorded Mandible merge into this branch)"
    elif $a.status == "error" then "  base history: check failed: \($a.error)"
    else
      "  base history: commits that are not operator-signed:",
      ($a.unexpected[] | "    \(.sha[0:10]) \(.subject) (\(
        if .kind == "unapproved_merge" then "Mandible merge of request:\(.request_id[0:8]) without an approval"
        elif .kind == "known_signer" then "signed by \(.signer), not an operator key"
        elif .kind == "unknown_signer" then "signed by unknown key \(.fingerprint)"
        elif .kind == "invalid_signature" then "invalid signature"
        else "unsigned" end))"),
      ($a.missing_merges[] | "    \(.sha[0:10]) Mandible merge of request:\(.request_id[0:8]) no longer in the branch history"),
      (if $a.truncated then "    only the newest \($a.checked_commits) commits were checked" else empty end)
    end),
  (.outcome_report // empty | .steps as $steps |
    ["action", "finalizer", "hook", "branch_removal"] as $kinds |
    {action: ["action", "actions"], finalizer: ["finalizer step", "finalizer steps"], hook: ["hook", "hooks"],
     branch_removal: ["branch removed", "branches removed"]} as $noun |
    ([$kinds[] as $k | [$steps[] | select(.kind == $k and .state == "done")] | length | select(. > 0) as $n
      | "\($n) \($noun[$k][if $n == 1 then 0 else 1 end])"] | select(length > 0) | "  done: " + join(", ")),
    ($kinds[] as $k | [$steps[] | select(.kind == $k and .state != "done")] | group_by([.state, .reason])[]
      | "  \($k | gsub("_"; " ")) \(.[0].state)\(if .[0].reason then ", \(.[0].reason)" else "" end) (\(length)): \(map(subject) | join(", "))"),
    ($steps[] | select(.kind == "hook" and .state == "failed" and .detail) |
      "  \(.hook_id) output:", (.detail | split("\n")[] | "    \(.)")))'
