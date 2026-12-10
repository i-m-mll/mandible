#!/usr/bin/env bash
# Merge-specific request preparation. Sourced by request.sh after parsing.

prepare_merge_request() {
source "${MANDIBLE_CLI_DIR}/request-preflight.sh"
source "${MANDIBLE_CLI_DIR}/commit-subject.sh"

# Canonical message fields are composed from explicit inputs.
validate_issue_ref_tokens() {
  local ref
  for ref in ${ISSUE_REFERENCES[@]+"${ISSUE_REFERENCES[@]}"} ${ISSUE_CLOSURES[@]+"${ISSUE_CLOSURES[@]}"}; do
    if [[ -z "$ref" || "$ref" =~ [[:space:]] ]]; then
      echo "Error: issue ref '${ref}' must be a single token with no whitespace or newlines." >&2
      exit 2
    fi
  done
}

# git's commit-message cleanup drops a '#'-leading line, which would make the
# merge commit differ from the message Mandible composes. Refused here, before
# any protected-root or Git side effect; the daemon refuses it too.
reject_comment_lines() {
  local flag="$1" text="$2" offending
  offending=$(printf '%s\n' "$text" | grep -nE '^#' || true)
  if [[ -n "$offending" ]]; then
    echo "Error: ${flag} may not contain lines starting with '#':" >&2
    printf '%s\n' "$offending" >&2
    exit 2
  fi
}

# The root of the cwd's repository: the parent of its common Git dir, so a
# linked worktree resolves to its main checkout.
local_git_repo_root() {
  local git_common
  git_common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  dirname "$git_common"
}

# The registered project a ref (key, name, or absolute checkout path) resolves
# to, as `<id>\t<key>`. The daemon's project registry is the only resolver;
# an unknown or ambiguous ref fails after the API reports why.
resolve_registered_project() {
  local ref="$1" response
  response=$(api_get "/api/projects/$(urlencode "$ref")") || return
  printf '%s' "$response" | jq -er '.project | select(.id and .project_key) | "\(.id)\t\(.project_key)"'
}

# --- Review text ---
# Issue 426056c — the request carries its Description, Verification and
# optional Caveats as separate fields; Mandible composes the Git message
# `Merge <branch>: <title>` from them. Checked here, before any protected-root
# or Git side effect.

if [[ -z "${verification_text//[[:space:]]/}" ]]; then
  echo "Error: --verification text must not be empty." >&2
  exit 2
fi
reject_comment_lines "the Description" "$change_message_body"
reject_comment_lines "--verification" "$verification_text"
reject_comment_lines "--caveats" "$caveats_text"
validate_issue_ref_tokens

# Issues 4cb0003 and a8bce67 — the title is the merge commit's author-written
# subject; refuse rather than truncate.
if ! title_refusal=$(mandible_commit_subject_refusal "$title" "A merge request --title"); then
  printf 'Error: %s\n' "${title_refusal:-the commit subject rule could not be applied.}" >&2
  exit 2
fi

# --- Validate local git context against requested repo ---

# The cwd checkout and any --repo value must name one registered project, and
# the request carries that project's key, never a directory name.
local_repo_root=$(local_git_repo_root || true)
if [[ -z "$local_repo_root" ]]; then
  echo "Error: cannot resolve the cwd git repo${repo:+ while target repo '${repo}' was requested}." >&2
  echo "Run mandible request merge from the target repo worktree, or submit through the daemon/API route when local git context is unavailable." >&2
  exit 1
fi
local_project=$(resolve_registered_project "$local_repo_root") || {
  (( $? == API_NO_ANSWER )) || echo "Error: cannot resolve cwd git repo '${local_repo_root}' to a registered Mandible project." >&2
  exit 1
}
if [[ -n "$repo" ]]; then
  target_project=$(resolve_registered_project "$repo") || {
    (( $? == API_NO_ANSWER )) || echo "Error: cannot resolve target repo '${repo}' to a registered Mandible project." >&2
    exit 1
  }
  if [[ "${target_project%%$'\t'*}" != "${local_project%%$'\t'*}" ]]; then
    echo "Error: cwd git repo '${local_repo_root}' is project '${local_project#*$'\t'}', which does not match target repo '${repo}' (project '${target_project#*$'\t'}')." >&2
    echo "Run mandible request merge from the target repo worktree, or submit through the daemon/API route when local git context is unavailable." >&2
    exit 1
  fi
fi
repo="${local_project#*$'\t'}"

# --- Target branch ---
# Mandible chooses the target a request names none for (the work unit's parent
# branch, else the repository's merge base); the local checks below use its
# answer, and the submission leaves base_branch unset so the daemon applies the
# same rule.
if [[ -n "$target_override" ]]; then
  base_branch="$target_override"
else
  base_branch=$(mandible_request_resolve_merge_base "$repo" "$local_repo_root" "$branch") || {
    (( $? == API_NO_ANSWER )) || echo "Error: Mandible could not choose a target branch for '${branch}'; pass --target." >&2
    exit 1
  }
fi

# --- Auto-detect cwd (protected branch worktree) ---

if [[ -n "$cwd_override" ]]; then
  target_cwd="$cwd_override"
else
  target_cwd=$(branch_worktree "$base_branch") || target_cwd=""
  if [[ -z "$target_cwd" ]]; then
    echo "Error: cannot find worktree for protected branch '${base_branch}'" >&2
    exit 1
  fi
fi

# --- Validate CWD and branch ---
# Bug: 4594641 — validate target_cwd is on the protected branch and that the
# source branch exists in the repo, before submitting. Catches misconfigured
# --cwd overrides and cross-repo submission mistakes.

RED='\033[0;31m'
RESET='\033[0m'

if [[ "$force" != "true" ]]; then
  # Validation 1: Confirm target_cwd is on the protected branch
  cwd_branch=$(git -C "$target_cwd" symbolic-ref --quiet --short HEAD 2>/dev/null || echo "")
  if [[ "$cwd_branch" != "$base_branch" ]]; then
    echo -e "${RED}Error: target CWD '$target_cwd' is on branch '$cwd_branch', expected '$base_branch'${RESET}" >&2
    echo "The CWD for merge must be the worktree tracking the protected branch." >&2
    echo "Use --cwd to specify the correct protected branch worktree, or --force to skip this check." >&2
    exit 1
  fi

  # Validation 2: Confirm the source branch exists in that repo
  if ! git -C "$target_cwd" rev-parse --verify "refs/heads/$branch" >/dev/null 2>&1; then
    echo -e "${RED}Error: branch '$branch' not found in repo at '$target_cwd'${RESET}" >&2
    echo "Ensure you are submitting from the correct repository." >&2
    exit 1
  fi
fi

# --- Verify branch has unique commits ---

# Two dots on purpose (unlike the diff range below, issue 1512471): the
# question here is "does this branch carry commits the base does not have",
# which is exactly `base..branch`. Three dots would add the base's own new
# commits to the count and this guard would stop refusing already-merged
# branches.
base_sha=$(target_branch_sha "$base_branch" "$target_cwd")
if [[ -z "$base_sha" ]]; then
  echo "Error: target branch '${base_branch}' does not exist in '${target_cwd}'." >&2
  exit 1
fi
if is_unborn "$base_sha"; then
  unique_range=("$branch")
else
  unique_range=("${base_branch}..${branch}")
fi
if ! unique_log=$(git log --oneline "${unique_range[@]}" --); then
  echo "Error: could not list the commits '${branch}' adds to '${base_branch}'." >&2
  exit 1
fi
if [[ -z "$unique_log" ]]; then
  echo "Error: branch '${branch}' has no unique commits vs '${base_branch}' -- already merged?" >&2
  exit 1
fi

# --- Pre-flight: check merge cleanliness through Mandible ---
# This is the same read-only preflight used by `mandible request check` and the
# merge executor. It deliberately does not call user dotfiles policy scripts.
# It refuses the root checkout's state only where the merge's sync would
# fail (issue 860330d); other local edits stay where they are.
mandible_request_merge_preflight "$target_cwd" "$branch" "$base_branch" "$repo"
if left_in_place=$(git -C "$target_cwd" diff --name-only) && [[ -n "$left_in_place" ]]; then
  printf 'Local edits in %s stay in place across the merge:\n' "$target_cwd" >&2
  printf '%s\n' "$left_in_place" | sed 's/^/  /' >&2
fi

# --- Build command and metadata ---

printf -v command 'mandible request land %q --into %q' "$branch" "$base_branch"
head_branch="$branch"
execution_mode="daemon"

target_repo_root="$local_repo_root"
base_branch="$target_override"

}
