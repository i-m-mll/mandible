#!/usr/bin/env bash
# mandible review: verify the attestation of a review submission.
set -euo pipefail
source "${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}/api.sh"
source "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd -P)/command-syntax.sh"

command -v jq >/dev/null 2>&1 || { printf '%s\n' 'Error: jq is required.' >&2; exit 1; }
review_main() {
  case "${1:-}" in
    verify) shift ;;
    ""|-h|--help|help) mandible_command_help review; exit 0 ;;
    *) mandible_command_help review >&2; exit 2 ;;
  esac
  submission="" json=0
  binding=$(mandible_bind_arguments "review.verify" '{"submission":{"position":0},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"

  response=$(api_get "/api/review/submissions/$(urlencode "$submission")/verification") || {
    printf 'Error: could not read review submission %s.\n' "$submission" >&2
    exit 1
  }
  state=$(printf '%s\n' "$response" | jq -r .state)
  if [[ "$json" == 1 ]]; then
    printf '%s\n' "$response" | jq .
  else
    printf '%s\n' "$response" | api_jq_human '
      if .state == "signed" then
        "signed  submission \(.submission_id | mandible_short_id)  \(.statement.outcome.kind)  \(.statement.owner.kind) \(.statement.owner.briefing_id // .statement.owner.auth_request_id | mandible_short_id)",
        "key \(.fingerprint)  credential \(.credential_id | mandible_short_id)  signed \(.issued_at / 1000 | floor | todate)"
      elif .state == "unattested" then "unattested (\(.reason))  submission \(.submission_id | mandible_short_id)"
      else "invalid  submission \(.submission_id | mandible_short_id): \(.reason)" end'
    [[ "$state" != signed ]] || printf '%s\n' "$response" | jq .statement
  fi
  [[ "$state" == signed ]]
}

review_main "$@"
