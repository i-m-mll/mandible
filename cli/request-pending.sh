# Sourced helpers for a requester settling its own pending request.
# Requires api.sh.

request_state() {
  api_get "/api/requests/$(urlencode "$1")"
}

# Withdraw the request when it is still pending, with the current lifecycle
# revision and custody generation as the precondition.
request_withdraw_pending() {
  local request_id="$1" reason="$2" current
  current=$(request_state "$request_id") || return 1
  [[ "$(jq -r '.status' <<<"$current")" == pending ]] || return 0
  "${MANDIBLE_CLI_DIR:-$MANDIBLE_COMMAND_SYNTAX_DIR}/request-withdraw.sh" "$request_id" --reason "$reason" \
    --expected-revision "$(jq -r '.lifecycle_revision' <<<"$current")" \
    --expected-custody-generation "$(jq -r '.responsibility.custody_generation' <<<"$current")" >/dev/null
}
