# Sourced helpers for a requester settling its own pending auth request.
# Requires api.sh.

auth_request_state() {
  api_get "/api/auth/request/$(urlencode "$1")"
}

# Withdraw the request when it is still pending, with the current lifecycle
# revision and custody generation as the precondition.
auth_withdraw_pending() {
  local request_id="$1" reason="$2" current
  current=$(auth_request_state "$request_id") || return 1
  [[ "$(jq -r '.status' <<<"$current")" == pending ]] || return 0
  "${MANDIBLE_CLI_DIR:-$MANDIBLE_COMMAND_SYNTAX_DIR}/auth-withdraw.sh" "$request_id" --reason "$reason" \
    --expected-revision "$(jq -r '.lifecycle_revision' <<<"$current")" \
    --expected-custody-generation "$(jq -r '.responsibility.custody_generation' <<<"$current")" >/dev/null
}
