#!/usr/bin/env bash
# mandible overview: the calling session's overview and the items its agents author in it.

set -euo pipefail

API_HELPER="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}/api.sh"
source "$API_HELPER"
mandible_prepare_syntax_runtime || exit $?

fail() {
  printf 'mandible overview: %s\n' "$1" >&2
  exit "${2:-2}"
}

require_tools() {
  api_is_file_rpc || command -v curl >/dev/null 2>&1 || fail "curl not found" 1
  command -v jq >/dev/null 2>&1 || fail "jq not found" 1
}

# Sends one request and prints the response body; a refusal is reported on stderr and exits 22.
call() {
  local method="$1" path="$2" payload="${3:-}" response_file code response error_code message
  require_tools
  response_file="$(api_temp_file)"
  code="$(api_send_capture "$method" "$path" "$payload" "$response_file")"
  response="$(cat "$response_file")"
  rm -f "$response_file"
  if [[ "$code" =~ ^2 ]]; then printf '%s' "$response"; return 0; fi
  error_code="$(printf '%s' "$response" | jq -r '.code // empty' 2>/dev/null || true)"
  message="$(printf '%s' "$response" | jq -r '.error // .message // empty' 2>/dev/null || true)"
  printf 'mandible overview: request failed (status=%s' "$code" >&2
  [[ -z "$error_code" ]] || printf ', code=%s' "$error_code" >&2
  printf ')' >&2
  [[ -z "$message" ]] || printf ': %s' "$message" >&2
  printf '\n' >&2
  exit 22
}

AGE_JQ='
  def age: ((now - (. / 1000)) | floor) as $s
    | if $s < 60 then "\($s)s" elif $s < 3600 then "\($s / 60 | floor)m"
      elif $s < 86400 then "\($s / 3600 | floor)h" else "\($s / 86400 | floor)d" end;
'

# One item as `show` prints it: its fields, a blank line, then its body.
ITEM_JQ="$AGE_JQ"'
  "item \(.ordinal) [\(.kind), \(.state.status)] \(.title)",
  "added by: \(.author_agent_ref), \(.created_at | age) ago",
  "updated: \(.updated_at | age) ago",
  (if .state.status == "closed" then
    "closed by: \(if .state.closed_by.kind == "agent" then .state.closed_by.agent_ref else "the user" end), \(.state.closed_at | age) ago",
    "outcome: \(.state.outcome)"
   else empty end),
  (if .body == "" then empty else "", .body end)
'

# One submission of the user's review on an item, after the item in `show`.
SUBMISSION_JQ="$AGE_JQ"'
  def value: if has("verdict") then .verdict elif has("option_key") then .option_key
    elif has("option_keys") then (.option_keys | join(", ")) elif has("rating") then "\(.rating) of 5" else .text end;
  "",
  "submission \(.ordinal), \(.created_at | age) ago\(if .current_version then "" else ", on an earlier version" end):",
  (.answers[] | "  answered \(.key): \(.value | value)"),
  (.annotations[] | if .kind == "comment" then "  commented on \"\(.quote)\": \(.body)"
    else "  suggested replacing \"\(.quote)\" with \"\(.replacement_text)\"\(if .body then ": \(.body)" else "" end)" end)
'

cmd_overview() {
  local json=0 binding response
  binding=$(mandible_bind_arguments "overview" '{"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  response="$(call POST /api/overview/review "{}")"
  if (( json )); then printf '%s\n' "$response" | jq .; return; fi
  printf '%s\n' "$response" | api_jq_human "$AGE_JQ"'
    .url,
    (if (.approvals | length) > 0 then "", "Awaiting your approval:",
      (.approvals[] | "  request:\(.short_id)\t\(.type)\t\(.title)") else empty end),
    (if (.reminders | length) > 0 then "", "Armed reminders:",
      (.reminders[] | "  reminder:\(mandible_display_id)\t\(.revision.payload.message)") else empty end),
    ([.items[] | select(.state.status == "open")] as $open
      | if ($open | length) > 0 then "", "Open items:",
          ($open[] | "  \(.ordinal)\t\(.kind)\t\(.title)\t\(.updated_at | age)") else empty end)
  '
}

cmd_url() {
  mandible_bind_arguments "overview.url" '{}' "$@" >/dev/null || return $?
  call GET /api/overview | jq -r .url
}

# Prints an item route's response: the item as JSON, or one line naming it and its state.
print_item() {
  local json="$1" response="$2"
  if (( json )); then printf '%s\n' "$response" | jq .; return; fi
  printf '%s\n' "$response" | jq -r '.item | "item \(.ordinal) [\(.kind), \(.state.status)] \(.title)"'
}

cmd_add() {
  local kind="" title="" message="" json=0 binding payload response message_given=0
  binding=$(mandible_bind_arguments "overview.add" '{"kind":{"option":"kind"},"title":{"option":"title"},"message":{"option":["m","message"]},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  for arg in "$@"; do [[ "$arg" != "-m" && "$arg" != "--message" && "$arg" != --message=* ]] || message_given=1; done
  # From stdin the body is exact but for one trailing newline.
  if (( ! message_given )) && [[ ! -t 0 ]]; then message="$(cat; printf .)"; message="${message%.}"; message="${message%$'\n'}"; fi
  payload="$(jq -n --arg kind "$kind" --arg title "$title" --arg body "$message" '{kind:$kind, title:$title, body:$body}')"
  response="$(call POST /api/overview/items "$payload")"
  if (( json )); then printf '%s\n' "$response" | jq .; else printf '%s\n' "$response" | jq -r .item.ordinal; fi
}

cmd_show() {
  local n="" json=0 binding response
  binding=$(mandible_bind_arguments "overview.show" '{"n":{"position":0},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  response="$(call GET "/api/overview/items/$(urlencode "$n")")"
  if (( json )); then printf '%s\n' "$response" | jq .; return; fi
  printf '%s\n' "$response" | jq -r "(.item | $ITEM_JQ), (.submissions[]? | $SUBMISSION_JQ)"
}

cmd_edit() {
  local n="" kind="" title="" message="" json=0 binding payload arg
  local -a fields=()
  binding=$(mandible_bind_arguments "overview.edit" '{"n":{"position":0},"kind":{"option":"kind"},"title":{"option":"title"},"message":{"option":["m","message"]},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  # A field is replaced when its option is given, so `-m ""` empties the body.
  for arg in "$@"; do
    case "$arg" in
      --kind|--kind=*) fields+=(kind) ;;
      --title|--title=*) fields+=(title) ;;
      -m|--message|--message=*) fields+=(body) ;;
    esac
  done
  (( ${#fields[@]} > 0 )) || fail "edit requires --kind, --title or -m"
  payload="$(jq -n --arg kind "$kind" --arg title "$title" --arg body "$message" --args '$ARGS.positional as $f
    | {kind:$kind, title:$title, body:$body} | with_entries(select(.key as $k | $f | index($k)))' "${fields[@]}")"
  print_item "$json" "$(call PATCH "/api/overview/items/$(urlencode "$n")" "$payload")"
}

cmd_close() {
  local n="" outcome="" json=0 binding
  binding=$(mandible_bind_arguments "overview.close" '{"n":{"position":0},"outcome":{"option":"outcome"},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  print_item "$json" "$(call POST "/api/overview/items/$(urlencode "$n")/close" "$(jq -n --arg outcome "$outcome" '{outcome:$outcome}')")"
}

cmd_reopen() {
  local n="" json=0 binding
  binding=$(mandible_bind_arguments "overview.reopen" '{"n":{"position":0},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  print_item "$json" "$(call POST "/api/overview/items/$(urlencode "$n")/reopen" "{}")"
}

cmd_move() {
  local to="" json=0 binding response
  binding=$(mandible_bind_arguments "overview.move" '{"to":{"option":"to"},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  response="$(call POST /api/overview/move "$(jq -n --arg to "$to" '{to:$to}')")"
  if (( json )); then printf '%s\n' "$response" | jq .; return; fi
  printf '%s\n' "$response" | jq -r '.to as $to | .moved[] | "item \(.from_ordinal) -> \(.item.ordinal) in \($to)\t\(.item.title)"'
}

case "${1:-}" in
  -h|--help|help) mandible_command_help overview ;;
  url) shift; cmd_url "$@" ;;
  add) shift; cmd_add "$@" ;;
  show) shift; cmd_show "$@" ;;
  edit) shift; cmd_edit "$@" ;;
  close) shift; cmd_close "$@" ;;
  reopen) shift; cmd_reopen "$@" ;;
  move) shift; cmd_move "$@" ;;
  *) cmd_overview "$@" ;;
esac
