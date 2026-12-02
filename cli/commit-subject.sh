#!/usr/bin/env bash
# The commit subject rule of src/request-change-message.ts
# (commitSubjectRequirement, commitMessageRequirement), for clients that run
# without the daemon. Each function prints the refusal and returns 1, or
# returns 0 when the rule holds.
source "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd -P)/request-contract.generated.sh"

_mandible_commit_rule() {
  local mode="$1" text="$2" role="${3:-The commit subject}" refusal
  refusal=$(jq -rn --arg mode "$mode" --arg text "$text" --arg role "$role" \
    --argjson max "$MANDIBLE_COMMIT_SUBJECT_MAX_LENGTH" '
    def subject_refusal:
      if test("\\S") | not then "\($role) must be nonblank."
      elif test("[\r\n]") then "\($role) must be one line."
      elif length > $max then "\($role) may be at most \($max) characters; this one has \(length)."
      else empty end;
    if $mode == "subject" then $text | subject_refusal
    else
      $text | gsub("\r"; "") | split("\n") | map(sub("[ \t]+$"; ""))
      | until(length == 0 or .[0] != ""; .[1:])
      | until(length == 0 or .[-1] != ""; .[:-1])
      | ((.[0] // "") | subject_refusal)
        // (if length > 1 and .[1] != "" then "The commit subject must be followed by a blank line before the body." else empty end)
    end') || return 2
  [[ -z "$refusal" ]] || { printf '%s\n' "$refusal"; return 1; }
}

mandible_commit_subject_refusal() { _mandible_commit_rule subject "$@"; }
mandible_commit_message_refusal() { _mandible_commit_rule message "$1"; }
