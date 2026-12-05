#!/usr/bin/env bash
# mandible request merge|<kind>: Submit a merge request, or a request of another kind, to Mandible.
#
# A merge into a target Mandible does not gate (not protected, and no
# --approval) executes before this command returns: Mandible admits the merge
# and returns its candidate, this command makes the merge commit with the
# caller's own Git configuration (signed exactly when commit.gpgSign is true),
# and Mandible lands it with the same accounting as an approved merge. Any
# failure before Mandible lands it withdraws the request. A gated request
# returns once submitted; `mandible request watch <request>` waits for its
# resolution.
#
# Usage: {{command request.merge}}
#        {{command request.command}}
#
# Required:
#   <branch>                Source branch (merge requests only)
#   --title <text>          Request title; for a merge, the commit subject (at most 72 characters)
#
# Description, required for every kind:
#   --message <text>        Authored review document (mutually exclusive with
#                           --message-file)
#   --message-file <file>   Read the authored Description from a file
#                           ('-' reads stdin)
# Merge-only:
#   --verification <text>   Verification section text: the checks run and their
#                           results
#
#   The agent authors only prose. Its first non-empty line is the <outcome>;
#   the CLI prefixes it with "Merge <branch>: " so the subject stays
#   merge-recognizable. Everything after that line is the body, where the agent
#   writes the "Why:" section and, optionally, a "Caveats:" section. The CLI
#   owns the rest of the template:
#
#       Merge <branch>: <outcome>
#
#       Why:
#       <one short agent-authored paragraph>
#
#       Verification:
#       <--verification text>
#
#       Caveats:
#       <agent-authored; omitted when empty>
#
#   The machine-owned "Verification:" section is inserted immediately before a
#   "Caveats:" heading when one is present, otherwise appended after the body.
#   Issue associations and closures are carried only in structured fields.
#   Authoring a "Verification:" heading or a "#"-leading line is an error.
#
#   The daemon refuses a merge request, including a supersession, that lacks
#   the message or the verification text.
#
# Options:
#   --diff-summary <text>   Unified diff for a non-merge request (the daemon captures a merge's own)
#   --repo <project>        Registered project (merge: resolved from the cwd checkout and must match it)
#   --cwd <path>            Merge: protected worktree override. Other types: required execution directory
#   --target <branch>       Target branch (default: the work unit's parent branch, else the
#                           repository's merge base, as Mandible decides)
#   --approval              Wait for human approval even when the target is not protected
#   --depends-on <id>       Repeat for each prerequisite that must finish before approval
#   --supersedes <id>       Atomically replace this exact pending or returned request
#   --narrative <file>      Markdown reasons and change references
#   --expected-revision <n> Required with --supersedes
#   --expected-custody-generation <n> Required with --supersedes
#   --drop-superseded-action <ordinal>:<reason>
#                           Explicitly dispose one staged predecessor action
#   --issue <id>            Issue ID to reference for context (repeatable; does not close)
#   --ref-issue <id>        Alias for --issue
#   --closes-issue <id>     Issue ID to close on successful merge (repeatable)
#   --keeps-open <id>=<what remains>
#                           Keep a landed issue open and record what remains of it
#                           once the merge completes (repeatable)
#
#   The daemon accounts for every issue the merge lands (relative to the
#   target): an issue whose worker status is done closes unless kept open; an
#   issue with an open child or work the head does not contain is held, and if
#   it would close, closes once the merge finds those holds released; any other
#   landed issue needs --closes-issue or --keeps-open, and the request is
#   refused until each has one.
#   --promote-briefing <group> <expected-base> <proposal>
#                           After successful convergence, promote the exact
#                           active proposal to this Briefing group's Base
#   --command <command>     Exact shell command for a request of a kind other than merge; reviewed before execution
#   --handoff <text>        Post-merge handoff note for next session
#   --dirty-policy <policy> Protected-root dirty policy: block, allow-untracked, stash, branch-off
#   --dirty-branch-prefix <prefix>
#                           Branch prefix for --dirty-policy branch-off (default from mandible.toml or shelve/protected-root)
#   --json                  Print the submission response as JSON
#   --force / -f             Skip CWD validation checks
#
# Exit codes:
#   0   Gated request submitted, or ungated merge landed
#   1   Runtime failure (unreachable daemon, bad server response, or an
#       ungated merge that did not land)
#   2   Usage/validation error
#   3   Refused as a duplicate: an existing request in THIS repo already covers
#       this branch pair. Nothing was queued (issue 608d1db). Duplicate
#       detection is scoped to the repository, so the same branch name in a
#       different repo submits normally.
#
# Bug: c23f479 -- unified request submission + polling
#
# NOTE: If this script or the mandible CLI is being renamed/moved in the branch
# being merged, submit the request from the main worktree instead — the stored
# command must exist on the target branch at merge time.

source "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd -P)/command-syntax.sh"
set -eEuo pipefail
# An unhandled failure names itself rather than exiting silently (issue c8817ff).
# The ERR trap only records, since -E runs it in subshells too; the EXIT trap,
# which subshells do not inherit, reports a failure that ended this script
# (issue 9904147).
stopped_command=""
stopped_status=""
trap 'stopped_status=$?; stopped_command=$BASH_COMMAND' ERR

# MANDIBLE_PORT and MANDIBLE_BASE are exported by the dispatcher
GIT_ENV_HELPER="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}/git-env.sh"
source "$GIT_ENV_HELPER"

API_HELPER="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}/api.sh"
source "$API_HELPER"
source "$(dirname "$API_HELPER")/tag-notice.sh"

# Installed after api.sh, which sets its own EXIT trap.
request_exit() {
  [[ -z "${tmp_response:-}" ]] || rm -f "$tmp_response"
  api_cleanup_temp_files
  [[ -z "$stopped_command" ]] || printf 'Error: mandible request merge stopped: `%s` exited %s.\n' "$stopped_command" "$stopped_status" >&2
}
trap request_exit EXIT

MANDIBLE_CLI_DIR="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}"

# --- Usage ---

usage() {
  mandible_command_help request
}

# --- Argument parsing ---

branch=""
title=""
command=""
command_set=0
base_branch=""
head_branch=""
target_repo_root=""
protected_root_dirty_action_json="null"
execution_mode="daemon"
commit_message=""
change_message_text=""
change_message_file=""
change_message_set=0
verification_text=""
narrative_file=""
narrative_set=0
canonical_message="false"
diff_summary=""
post_merge_handoff=""
DEPENDS_ON_IDS=()
supersedes_request_id=""
expected_revision=""
expected_custody_generation=""
SUPERSEDED_ACTION_DISPOSITIONS=()
ISSUE_REFERENCES=()
ISSUE_CLOSURES=()
KEEPS_OPEN=()
repo=""
cwd_override=""
target_override=""
json=0
force=false
dirty_policy=""
dirty_branch_prefix=""
space_publication_id=""
promote_briefing_group=""
promote_briefing_expected_base=""
promote_briefing_proposal=""
approval_required=0
tags_json='[]'

request_type="${1:?request kind}"
shift
binding=$(mandible_bind_main_arguments "@request $request_type" '{"tags_json":{"option":"tag","array":true,"json":true},"space_publication_id":{"option":"space-publication"},"title":{"option":"title"},"command":{"option":"command"},"command_set":{"option":"command","constant":"1"},"change_message_text":{"option":"message"},"change_message_set":[{"option":"message","constant":"1"},{"option":"message-file","constant":"1"}],"change_message_file":{"option":"message-file"},"verification_text":{"option":"verification"},"narrative_file":{"option":"narrative"},"narrative_set":{"option":"narrative","constant":"1"},"diff_summary":{"option":"diff-summary"},"post_merge_handoff":{"option":"handoff"},"dirty_policy":{"option":"dirty-policy"},"dirty_branch_prefix":{"option":"dirty-branch-prefix"},"DEPENDS_ON_IDS":{"option":"depends-on","array":true},"supersedes_request_id":{"option":"supersedes"},"expected_revision":{"option":"expected-revision"},"expected_custody_generation":{"option":"expected-custody-generation"},"SUPERSEDED_ACTION_DISPOSITIONS":{"option":"drop-superseded-action","array":true},"ISSUE_REFERENCES":{"option":["issue","ref-issue","references-issue"],"array":true},"ISSUE_CLOSURES":{"option":["closes-issue","close-issue"],"array":true},"KEEPS_OPEN":{"option":"keeps-open","array":true},"promote_briefing_group":{"option":"promote-briefing","valueIndex":0},"promote_briefing_expected_base":{"option":"promote-briefing","valueIndex":1},"promote_briefing_proposal":{"option":"promote-briefing","valueIndex":2},"repo":{"option":"repo"},"cwd_override":{"option":"cwd"},"target_override":{"option":"target"},"json":{"option":"json","constant":"1"},"approval_required":{"option":"approval","constant":"1"},"force":{"option":["force","f"],"constant":"true"},"branch":{"position":0}}' "$@") || exit $?
eval "$binding"
# The daemon resolves a relative path against its own working directory.
[[ -z "$cwd_override" ]] || cwd_override=$(api_resolve_user_path "$cwd_override")

if [[ -z "$title" ]]; then
  echo "Error: --title is required" >&2
  exit 2
fi
if [ $(( ${#ISSUE_REFERENCES[@]} + ${#ISSUE_CLOSURES[@]} + ${#KEEPS_OPEN[@]} )) -eq 0 ]; then
  echo "Error: at least one --issue <id>, --closes-issue <id>, or --keeps-open <id>=<what remains> is required" >&2
  exit 1
fi
keeps_open_actions_json='[]'
for keep in ${KEEPS_OPEN[@]+"${KEEPS_OPEN[@]}"}; do
  keep_issue="${keep%%=*}"
  keep_remainder="${keep#*=}"
  if [[ "$keep_issue" == "$keep" || -z "${keep_issue//[[:space:]]/}" || -z "${keep_remainder//[[:space:]]/}" ]]; then
    echo "Error: --keeps-open must be <id>=<what remains>, with both parts non-empty" >&2
    exit 2
  fi
  keeps_open_actions_json=$(jq -c --arg issue "$keep_issue" --arg remainder "$keep_remainder" \
    '. + [{kind: "issue_keep_open", target_issue_ref: $issue, payload: {remainder: $remainder}}]' <<<"$keeps_open_actions_json")
done
# Issue 7d64d8f — the canonical change message has exactly one source.
if [[ -n "$change_message_text" && -n "$change_message_file" ]]; then
  echo "Error: --message and --message-file are mutually exclusive" >&2
  exit 2
fi

if [[ $narrative_set -eq 1 ]] && { [[ ! -f "$narrative_file" || ! -s "$narrative_file" ]] ||
  ! iconv -f UTF-8 -t UTF-8 < "$narrative_file" > /dev/null; }; then
  echo "Error: --narrative requires a nonempty UTF-8 file" >&2
  exit 2
fi

# The kind is the verb the dispatcher routed on.
valid_types="merge force-push branch-delete config-change data-delete"
if [[ "$request_type" == *[[:space:]]* || " $valid_types " != *" $request_type "* ]]; then
  echo "Error: invalid request kind '$request_type'. Must be one of: $valid_types" >&2
  exit 2
fi
if [[ -n "$promote_briefing_group" && "$request_type" != "merge" ]]; then
  echo "Error: --promote-briefing requires a merge request" >&2
  exit 2
fi
if [[ "$request_type" == "merge" ]]; then
  if [[ -z "$branch" ]]; then
    echo "Error: merge requests require a source branch" >&2
    exit 2
  fi
  if [[ $command_set -eq 1 ]]; then
    echo "Error: --command cannot override a merge; its command is derived from the reviewed branches" >&2
    exit 2
  fi
  if [[ "$branch" == integration/mandible-iab-preview-* ]]; then
    echo "Error: persistent IAB preview branches cannot be submitted for protected merge; create a disposable delivery branch at the exact reviewed preview HEAD." >&2
    exit 2
  fi
else
  if [[ -n "$branch" || -n "$target_override" || "$approval_required" == 1 || -n "$dirty_policy" || -n "$dirty_branch_prefix" || "$force" == "true" || -n "$verification_text" || -n "$post_merge_handoff" || ${#ISSUE_CLOSURES[@]} -gt 0 || ${#KEEPS_OPEN[@]} -gt 0 ]]; then
    echo "Error: branches, verification, closure, handoff, approval, and protected-root options require a merge request" >&2
    exit 2
  fi
  if [[ $command_set -ne 1 || -z "${command//[[:space:]]/}" ]]; then
    echo "Error: mandible request $request_type requires an explicit non-empty --command; no operation is inferred" >&2
    exit 2
  fi
  if [[ -z "$cwd_override" || -z "$repo" ]]; then
    echo "Error: $request_type requests require explicit --cwd and --repo execution context" >&2
    exit 2
  fi
fi
change_message_body=""
if [[ -n "$change_message_file" ]]; then
  if [[ "$change_message_file" == "-" ]]; then
    change_message_body=$(cat)
  else
    if [[ ! -f "$change_message_file" ]]; then
      echo "Error: --message-file '${change_message_file}' does not exist" >&2
      exit 2
    fi
    change_message_body=$(cat "$change_message_file")
  fi
else
  change_message_body="$change_message_text"
fi

if [[ -z "${change_message_body//[[:space:]]/}" ]]; then
  echo "Error: the Description is empty" >&2
  exit 2
fi

if [[ "$request_type" != "merge" ]]; then
  commit_message="$change_message_body"
fi

if [[ ${#SUPERSEDED_ACTION_DISPOSITIONS[@]} -gt 0 && -z "$supersedes_request_id" ]]; then
  echo "Error: --drop-superseded-action requires --supersedes" >&2
  exit 2
fi
if [[ -n "$supersedes_request_id" ]] && { [[ ! "$expected_revision" =~ ^[0-9]+$ ]] || [[ ! "$expected_custody_generation" =~ ^[0-9]+$ ]]; }; then
  echo "Error: --supersedes requires --expected-revision and --expected-custody-generation" >&2
  exit 2
fi
superseded_action_dispositions_json='[]'
for disposition in ${SUPERSEDED_ACTION_DISPOSITIONS[@]+"${SUPERSEDED_ACTION_DISPOSITIONS[@]}"}; do
  ordinal="${disposition%%:*}"
  disposition_reason="${disposition#*:}"
  if [[ "$ordinal" == "$disposition" || ! "$ordinal" =~ ^[1-9][0-9]*$ || -z "${disposition_reason//[[:space:]]/}" ]]; then
    echo "Error: --drop-superseded-action must be <positive-ordinal>:<reason>" >&2
    exit 2
  fi
  superseded_action_dispositions_json=$(jq -c \
    --argjson ordinal "$ordinal" --arg reason "$disposition_reason" \
    '. + [{ordinal: $ordinal, reason: $reason}]' <<<"$superseded_action_dispositions_json")
done

# Each preparer supplies command and execution context. Submission below does
# not infer an operation from its label.
case "$request_type" in
  merge)
    source "${MANDIBLE_CLI_DIR}/request-merge.sh"
    prepare_merge_request
    ;;
  *)
    source "${MANDIBLE_CLI_DIR}/request-command.sh"
    prepare_command_request
    ;;
esac

# Requester attribution uses the provider-native session id already carried by
# the CLI's allowlisted ambient identity contract.
requester_session_id=$(api_current_agent_ref)

# --- Build issue relationship JSON arrays ---
# Bug: 7b83c1f — reference-only issues are distinct from close-on-merge issues.

depends_on_ids_json='[]'
if [[ ${#DEPENDS_ON_IDS[@]} -gt 0 ]]; then
  depends_on_ids_json=$(printf '%s\n' "${DEPENDS_ON_IDS[@]}" | jq -R . | jq -sc .)
fi
issue_references_json="null"
if [[ ${#ISSUE_REFERENCES[@]} -gt 0 ]]; then
  issue_references_json=$(printf '%s\n' "${ISSUE_REFERENCES[@]}" | jq -R . | jq -sc .)
fi
issue_closures_json="null"
if [[ ${#ISSUE_CLOSURES[@]} -gt 0 ]]; then
  issue_closures_json=$(printf '%s\n' "${ISSUE_CLOSURES[@]}" | jq -R . | jq -sc .)
fi
actions_json=$(jq -nc --argjson closures "$issue_closures_json" --argjson keeps "$keeps_open_actions_json" '
  (($closures // []) | map({
    kind: "issue_close",
    target_issue_ref: .,
    payload: {}
  })) + $keeps
')
# Actions about no issue are filed under the request's first referenced issue, else its first closure or kept issue.
action_target_issue=""
if [[ ${#ISSUE_REFERENCES[@]} -gt 0 ]]; then
  action_target_issue="${ISSUE_REFERENCES[0]}"
elif [[ ${#ISSUE_CLOSURES[@]} -gt 0 ]]; then
  action_target_issue="${ISSUE_CLOSURES[0]}"
else
  action_target_issue="${KEEPS_OPEN[0]%%=*}"
fi
if [[ -n "$promote_briefing_group" ]]; then
  actions_json=$(jq -nc \
    --argjson actions "$actions_json" \
    --arg target_issue_ref "$action_target_issue" \
    --arg group_ref "$promote_briefing_group" \
    --arg expected_base_bundle_ref "$promote_briefing_expected_base" \
    --arg proposal_bundle_ref "$promote_briefing_proposal" '
      $actions + [{
        kind: "briefing_group_promote",
        target_issue_ref: $target_issue_ref,
        payload: {
          group_ref: $group_ref,
          expected_base_bundle_ref: $expected_base_bundle_ref,
          proposal_bundle_ref: $proposal_bundle_ref
        }
      }]
    ')
fi

# --- Ungated merge ---
# Mandible admitted the merge without a human gate and returned its candidate.
# The merge commit is made here, in the caller's environment, so it carries the
# caller's identity and signature; Mandible then checks it against the
# candidate and lands it. A failure before Mandible lands the commit withdraws
# the request; a commit is never retried unsigned.

source "${MANDIBLE_CLI_DIR}/request-pending.sh"
became_gated=0

abandon_ungated_merge() {
  printf 'Error: %s\n' "$1" >&2
  if request_withdraw_pending "$request_id" "The ungated merge did not land: $1"; then
    printf 'Withdrew request %s.\n' "$(api_short_id "$request_id")" >&2
  else
    printf 'Error: request %s could not be withdrawn; withdraw it with mandible request withdraw.\n' "$(api_short_id "$request_id")" >&2
  fi
  exit 1
}

land_ungated_merge() {
  local base_sha head_sha tree_sha message_file sign_flag merge_sha execute_file execute_status executed
  local -a parents
  base_sha=$(jq -r '.candidate.base_sha' <<<"$response")
  head_sha=$(jq -r '.candidate.head_sha' <<<"$response")
  tree_sha=$(jq -r '.candidate.tree_sha' <<<"$response")
  message_file=$(api_temp_file)
  jq -j '.candidate.message' <<<"$response" >"$message_file"
  if is_unborn "$base_sha"; then
    parents=(-p "$head_sha")
  else
    parents=(-p "$base_sha" -p "$head_sha")
  fi
  sign_flag=""
  [[ "$(git -C "$target_cwd" config --type=bool --get commit.gpgSign || true)" != true ]] || sign_flag="-S"
  if ! merge_sha=$(git -C "$target_cwd" commit-tree ${sign_flag:+"$sign_flag"} "${parents[@]}" -F "$message_file" "$tree_sha"); then
    abandon_ungated_merge "git commit-tree${sign_flag:+ -S} could not make the merge commit."
  fi
  execute_file=$(api_temp_file)
  execute_status=$(api_send_capture POST "/api/requests/$(urlencode "$request_id")/execute" \
    "$(jq -c --arg sha "$merge_sha" '{merge_commit_sha: $sha, expected_revision: .lifecycle_revision, expected_custody_generation: .custody_generation}' <<<"$response")" \
    "$execute_file") || execute_status=""
  executed=$(cat "$execute_file")
  if [[ "$execute_status" =~ ^2 ]]; then
    response=$(jq -c --argjson executed "$executed" --arg sha "$merge_sha" \
      '. + {request: $executed.request, executed: $executed.executed, merge_commit_sha: $sha}' <<<"$response")
    [[ "$(jq -r '.executed' <<<"$response")" == true ]] && return 0
    printf 'Error: request %s failed while landing %s: %s\n' "$(api_short_id "$request_id")" "$merge_sha" \
      "$(jq -r '.error // .request.error // "no error reported"' <<<"$executed")" >&2
    exit 1
  fi
  if [[ "$execute_status" == 409 && "$(jq -r '.code' <<<"$executed" 2>/dev/null)" == approval_required ]]; then
    became_gated=1
    response=$(jq -c '. + {gated: true, executed: false}' <<<"$response")
    return 0
  fi
  if [[ "$execute_status" == 409 && "$(jq -r '.code' <<<"$executed" 2>/dev/null)" == lifecycle_conflict ]]; then
    abandon_ungated_merge "a Mandible update holds publication, so merge commit ${merge_sha} did not land: $(jq -r '.error // empty' <<<"$executed")"
  fi
  abandon_ungated_merge "Mandible did not land merge commit ${merge_sha} (HTTP ${execute_status:-unreachable}): $(jq -r '.error // empty' <<<"$executed" 2>/dev/null)"
}

# --- Submit to Mandible ---

payload=$(jq -nc \
  --arg command "$command" \
  --arg cwd "$target_cwd" \
  --arg title "$title" \
  --arg request_type "$request_type" \
  --arg execution_mode "$execution_mode" \
  --arg repo "$repo" \
  --arg base_branch "$base_branch" \
  --arg head_branch "$head_branch" \
  --arg diff_summary "$diff_summary" \
  --arg commit_message "$commit_message" \
  --rawfile narrative "${narrative_file:-/dev/null}" \
  --argjson canonical_message "$canonical_message" \
  --arg verification "$verification_text" \
  --arg post_merge_handoff "$post_merge_handoff" \
  --argjson depends_on_ids "$depends_on_ids_json" \
  --arg supersedes_request_id "$supersedes_request_id" \
  --arg expected_revision "$expected_revision" \
  --arg expected_custody_generation "$expected_custody_generation" \
  --argjson superseded_action_dispositions "$superseded_action_dispositions_json" \
  --arg session_id "$requester_session_id" \
  --arg target_repo_root "$target_repo_root" \
  --arg space_publication_id "$space_publication_id" \
  --argjson issue_references "$issue_references_json" \
  --argjson issue_closures "$issue_closures_json" \
  --argjson actions "$actions_json" \
  --argjson protected_root_dirty_action "$protected_root_dirty_action_json" \
  --arg approval_required "$approval_required" \
  --argjson tags "$tags_json" \
  '{
    command: $command,
    cwd: $cwd,
    title: $title,
    type: $request_type,
    execution_mode: $execution_mode,
    repo: $repo,
    base_branch: (if $base_branch == "" then null else $base_branch end),
    head_branch: (if $head_branch == "" then null else $head_branch end),
    diff_summary: $diff_summary,
    commit_message: (if $commit_message == "" then null else $commit_message end),
    canonical_message: $canonical_message,
    verification: (if $verification == "" then null else $verification end),
    post_merge_handoff: (if $post_merge_handoff == "" then null else $post_merge_handoff end),
    issue_references: $issue_references,
    issue_closures: $issue_closures,
    actions: $actions,
    supersedes_request_id: (if $supersedes_request_id == "" then null else $supersedes_request_id end),
    expected_revision: (if $expected_revision == "" then null else ($expected_revision | tonumber) end),
    expected_custody_generation: (if $expected_custody_generation == "" then null else ($expected_custody_generation | tonumber) end),
    superseded_action_dispositions: $superseded_action_dispositions,
    session_id: (if $session_id == "" then null else $session_id end),
    target_repo_root: (if $target_repo_root == "" then null else $target_repo_root end),
    protected_root_dirty_action: $protected_root_dirty_action
  } + (if $supersedes_request_id != "" and ($depends_on_ids | length) == 0 then {} else {depends_on_ids:$depends_on_ids} end)
    + (if $space_publication_id == "" then {} else {space_publication_id:$space_publication_id} end)
    + (if $narrative == "" then {} else {narrative:$narrative} end)
    + (if $approval_required == "1" then {approval_required:true} else {} end)
    + (if ($tags | length) == 0 then {} else {tags:$tags} end)') || exit $?

# Bug: de8d29c — use -w to capture HTTP status separately so we can distinguish
# a 409 Conflict (duplicate) from a connection failure. curl -sf treats HTTP 4xx
# as failures (exit 22), which triggered the "Mandible unreachable" fallback and
# caused a terminal pane to spawn instead of recognising the duplicate.
# The response body is written to a temp file; HTTP status in the exit variable.
tmp_response=$(mktemp)

http_status=$(api_send_capture POST "/api/requests" "$payload" "$tmp_response") || http_status=""

response=$(cat "$tmp_response" 2>/dev/null || echo "")

if [[ -z "$http_status" || "$http_status" == "000" ]]; then
  echo "Error: submission could not be confirmed. This CLI did not execute the command; inspect the queue before retrying." >&2
  exit 1
fi

if [[ "$http_status" == "409" ]]; then
  # Bug: 16985e8 — server detected a duplicate.
  #
  # Issue 608d1db — this is a refusal, not an outcome. It previously echoed the
  # caller's own --title and branch under an "Request (existing)" heading
  # and fell through to the SSE watch with exit 0, so a submitter saw its own
  # arguments printed beside a foreign request's id and concluded it had
  # queued. Nothing is queued here, so: report only the *stored* request's
  # identity, say plainly that nothing was queued, and exit non-zero (3, a
  # conflict distinct from usage errors 2 and runtime failures 1) so no script
  # or agent can read this as a submission.
  existing_id=$(printf '%s' "$response" | jq -r '.request_id // empty' 2>/dev/null || echo "")
  if [[ -z "$existing_id" ]]; then
    echo "Error: 409 but no existing request_id in response: $response" >&2
    exit 1
  fi
  existing_status=$(printf '%s' "$response" | jq -r '.existing.status // .status // "pending"' 2>/dev/null || echo "pending")
  existing_title=$(printf '%s' "$response" | jq -r '.existing.title // empty' 2>/dev/null || echo "")
  existing_repo=$(printf '%s' "$response" | jq -r '.existing.repo // empty' 2>/dev/null || echo "")
  existing_head=$(printf '%s' "$response" | jq -r '.existing.head_branch // empty' 2>/dev/null || echo "")
  existing_base=$(printf '%s' "$response" | jq -r '.existing.base_branch // empty' 2>/dev/null || echo "")

  {
    echo "Error: request REFUSED as a duplicate. Nothing was queued."
    echo "No new request was created by this submission."
    echo ""
    echo "The existing request that caused this refusal:"
    echo "  ID:     $(api_short_id "$existing_id")"
    echo "  Status: ${existing_status}"
    # Older daemons answer 409 without the `existing` block. Print nothing
    # rather than substituting this caller's arguments — an unlabelled echo of
    # the submitter's own input is exactly what made this refusal misread.
    [[ -n "$existing_title" ]] && echo "  Title:  ${existing_title}"
    [[ -n "$existing_repo" ]] && echo "  Repo:   ${existing_repo}"
    if [[ -n "$existing_head" ]]; then
      echo "  Branch: ${existing_head} -> ${existing_base:-?}"
    fi
    if [[ -z "$existing_title$existing_repo$existing_head" ]]; then
      echo "  (this daemon did not report the stored request's details;"
      echo "   run 'mandible request list' or open the dashboard to inspect it)"
    fi
    echo ""
    echo "If that request is the same work, update it:"
    echo "  PUT /api/requests/$(api_short_id "$existing_id")"
    echo "  Candidate bytes cannot be revised in place; use guarded supersession"
    echo "  so the daemon captures a new immutable change report."
    echo "If it is different work that merely shares a branch name, rename this"
    echo "branch or resolve the existing request first, then resubmit."
  } >&2
  exit 3
elif [[ "$http_status" != "201" ]]; then
  error_msg=$(printf '%s' "$response" | jq -r '.error // empty' 2>/dev/null || echo "")
  echo "Error: POST /api/requests returned HTTP ${http_status}" >&2
  [[ -n "$error_msg" ]] && echo "Server error: ${error_msg}" >&2
  exit 1
else
  request_id=$(printf '%s' "$response" | jq -r '.request_id // empty' 2>/dev/null || echo "")
  if [[ -z "$request_id" ]]; then
    echo "Error: no request_id in response: $response" >&2
    exit 1
  fi
  if [[ "$(jq -r '.gated' <<<"$response")" == false ]]; then
    land_ungated_merge
  fi
  if [[ $json -eq 1 ]]; then
    printf '%s\n' "$response" | jq .
    mandible_report_created_tags "$response" 1
    exit 0
  fi

  echo "$(tr '[:lower:]' '[:upper:]' <<<"${request_type:0:1}")${request_type:1} request submitted: $(api_short_id "$request_id")"
  echo "Title: ${title}"
  if [[ "$request_type" == "merge" ]]; then
    echo "Branch: ${head_branch} -> $(jq -r '.request.base_branch' <<<"$response")"
  else
    echo "Kind: ${request_type}"
  fi
  if [[ "$request_type" == "merge" ]]; then
    files_changed=$(printf '%s' "$response" | jq -r '.files_changed // empty' 2>/dev/null || echo "")
    additions=$(printf '%s' "$response" | jq -r '.additions // empty' 2>/dev/null || echo "")
    deletions=$(printf '%s' "$response" | jq -r '.deletions // empty' 2>/dev/null || echo "")
    if [[ "$files_changed" =~ ^[0-9]+$ && "$additions" =~ ^[0-9]+$ && "$deletions" =~ ^[0-9]+$ ]]; then
      echo "Files: ${files_changed} changed, +${additions} -${deletions} (server-captured)"
    else
      echo "Files: server-captured (this daemon did not return headline counts)"
    fi
    printf '%s' "$response" | jq -r -L "$MANDIBLE_COMMAND_SYNTAX_DIR" '
      include "issue-accounting";
      def reason: if .by == "done" then " (done)" elif .by == "fixed_by" then " (fixed_by)" else "" end;
      .issue_accounting // empty
      | (if (.closing | length) > 0 then "Closes with the merge:", (.closing[] | "  \(.issue) \(.title)\(reason)") else empty end),
        (if (conditional | length) > 0 then "Closes when released:", (conditional[] | .by = .closes_by | "  \(.issue) \(.title)\(reason): held by \(holds)") else empty end),
        (if (.kept_open | length) > 0 then "Kept open:", (.kept_open[] | "  \(.issue) \(.title): \(.remainder)") else empty end),
        (if (held_open | length) > 0 then "Held open:", (held_open[] | "  \(.issue) \(.title): held by \(holds)") else empty end)
    '
    if [[ "$(jq -r '.executed' <<<"$response")" == true ]]; then
      echo "Landed: $(jq -r '.merge_commit_sha' <<<"$response")"
    elif [[ $became_gated -eq 1 ]]; then
      echo "Waiting for approval in the approvals queue: the target became protected before the merge landed."
    else
      echo "Waiting for approval in the approvals queue."
    fi
  else
    echo "Waiting for approval in the approvals queue."
  fi
  mandible_report_created_tags "$response"
fi
