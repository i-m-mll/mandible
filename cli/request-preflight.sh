#!/usr/bin/env bash

mandible_request_preflight_check_script() {
  local script_dir
  script_dir="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
  printf "%s" "${script_dir}/request-check.sh"
}

mandible_request_merge_preflight() {
  local cwd="$1"
  local head_branch="$2"
  local base_branch="$3"
  local repo="${4:-}"

  local check_script
  check_script=$(mandible_request_preflight_check_script)
  if [[ ! -x "$check_script" ]]; then
    printf "Error: Mandible request check helper not found: %s\n" "$check_script" >&2
    return 1
  fi

  local -a args
  args=(--cwd "$cwd" --target "$base_branch" --branch "$head_branch" --json)
  if [[ -n "$repo" ]]; then
    args+=(--repo "$repo")
  fi

  local output status errors
  errors=$(mktemp)
  output=$(bash "$check_script" "${args[@]}" 2>"$errors") || true
  status=$(printf '%s' "$output" | jq -r '.check.status // empty' 2>/dev/null)
  if [[ -z "$status" ]]; then
    cat "$errors" >&2
    rm -f "$errors"
    printf "Error: Mandible merge preflight could not run the request check; nothing was submitted.\n" >&2
    return 1
  fi
  if [[ "$status" != "clean" ]]; then
    cat "$errors" >&2
    rm -f "$errors"
    printf "%s\n" "$output" >&2
    printf "Error: Mandible merge preflight failed. Resolve dirty state or conflicts before continuing.\n" >&2
    return 1
  fi
  rm -f "$errors"
}

# The target Mandible chooses for a merge of <head> from the repository at
# <root> when none is named. Prints the branch; fails when Mandible names none.
mandible_request_resolve_merge_base() {
  local repo="$1" root="$2" head_branch="$3" payload response base
  payload=$(jq -nc --arg repo "$repo" --arg root "$root" --arg head "$head_branch" '{repo: $repo, head_branch: $head, base_branch: null, cwd: $root, actions: []}')
  response=$(api_send POST "/api/requests/check" "$payload") || return
  base=$(jq -r '.check.base_branch // empty' <<<"$response")
  [[ -n "$base" ]] || return 1
  printf '%s' "$base"
}
