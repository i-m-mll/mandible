#!/usr/bin/env bash
# mandible agenda: the calling session's agenda, the items its agents author in it, and taking and handing agendas.

set -euo pipefail

API_HELPER="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}/api.sh"
source "$API_HELPER"
mandible_prepare_syntax_runtime || exit $?

fail() {
  printf 'mandible agenda: %s\n' "$1" >&2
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
  printf 'mandible agenda: request failed (status=%s' "$code" >&2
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

# A rule in full, as the hook prints it: an agent'"'"'s quote is marked until the user writes or confirms the text.
RULE_JQ='
  def rule_text: "rule \(.ordinal): \(.title)\(if .author.kind == "agent" then " (quoted by \(.author.agent_ref); not confirmed by the user)" else "" end)",
    (.body | select(. != "") | split("\n")[] | if . == "" then "" else "  \(.)" end);
'

# One item as `show` prints it: its fields, a blank line, then its body.
ITEM_JQ="$AGE_JQ"'
  "item \(.ordinal) [\(.kind), \(.state.status)] \(.title)",
  "ref: agenda-item:\(.short_id)",
  "position: \(.position | gsub("_"; " "))",
  "added by: \(if .author.kind == "agent" then .author.agent_ref else "the user" end), \(.created_at | age) ago",
  (if .kind == "rule" and .author.kind == "agent" then "quoted by an agent; not confirmed by the user" else empty end),
  "updated: \(.updated_at | age) ago",
  (if .pinned_at then "pinned: \(.pinned_at | age) ago" else empty end),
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
  "submission \(.ordinal), \(.attestation.state)\(if .attestation.state == "invalid" then " (\(.attestation.reason))" else "" end), \(.created_at | age) ago\(if .current_version then "" else ", on an earlier version" end)\(if .received then "" else ", not yet received by a session" end):",
  (.answers[] | "  answered \(.key): \(.value | value)"),
  (.annotations[] | if .kind == "comment" then "  commented on \"\(.quote)\": \(.body)"
    else "  suggested replacing \"\(.quote)\" with \"\(.replacement_text)\"\(if .body then ": \(.body)" else "" end)" end)
'

# One move of the item, after its submissions in `show`.
MOVE_JQ="$AGE_JQ"'
  "",
  "moved \(.moved_at | age) ago by \(if .moved_by.kind == "agent" then .moved_by.agent_ref else "the user" end): agenda \(.from.agenda_id) item \(.from.ordinal) -> agenda \(.to.agenda_id) item \(.to.ordinal)"
'

cmd_agenda() {
  local json=0 binding response
  binding=$(mandible_bind_arguments "agenda" '{"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  response="$(call POST /api/agenda/review "{}")"
  if (( json )); then printf '%s\n' "$response" | jq .; return; fi
  printf '%s\n' "$response" | api_jq_human "$AGE_JQ$RULE_JQ"'
    .url,
    (.needs_showing // empty | .line),
    ([.items[] | select(.kind == "rule" and .state.status == "open")] as $rules
      | if ($rules | length) > 0 then "", "Rules:", ($rules[] | rule_text) else empty end),
    (if (.approvals | length) > 0 then "", "Awaiting your approval:",
      (.approvals[] | "  request:\(.short_id)\t\(.type)\t\(.title)") else empty end),
    (if (.reminders | length) > 0 then "", "Armed reminders:",
      (.reminders[] | "  reminder:\(mandible_display_id)\t\(.revision.payload.message)") else empty end),
    ([.items[] | select(.kind != "rule" and .state.status == "open")] as $open
      | if ($open | length) > 0 then "", "Open items:",
          ($open[] | "  \(.ordinal)\t\(.kind)\t\(.position | gsub("_"; " "))\t\(.title)\t\(.updated_at | age)\(if .pinned_at then "\tpinned" else "" end)") else empty end)
  '
}

cmd_url() {
  mandible_bind_arguments "agenda.url" '{}' "$@" >/dev/null || return $?
  call GET /api/agenda | jq -r .url
}

# Prints an item route's response: the item as JSON, or one line naming it and its state.
print_item() {
  local json="$1" response="$2"
  if (( json )); then printf '%s\n' "$response" | jq .; return; fi
  printf '%s\n' "$response" | jq -r '.item | "item \(.ordinal) [\(.kind), \(.state.status)] \(.title)"'
}

cmd_add() {
  local kind="" title="" message="" quote="" json=0 binding payload response message_given=0 quote_given=0
  binding=$(mandible_bind_arguments "agenda.add" '{"kind":{"option":"kind"},"title":{"option":"title"},"message":{"option":["m","message"]},"quote":{"option":"quote"},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  for arg in "$@"; do
    case "$arg" in
      -m|--message|--message=*) message_given=1 ;;
      --quote|--quote=*) quote_given=1 ;;
    esac
  done
  if [[ "$kind" == rule ]]; then
    (( quote_given && ! message_given )) || fail "a rule is added by quoting the user: --quote <text>, without -m"
    payload="$(jq -n --arg title "$title" --arg quote "$quote" '{kind:"rule", title:$title, quote:$quote}')"
  else
    (( ! quote_given )) || fail "--quote belongs to --kind rule"
    # From stdin the body is exact but for one trailing newline.
    if (( ! message_given )) && [[ ! -t 0 ]]; then message="$(cat; printf .)"; message="${message%.}"; message="${message%$'\n'}"; fi
    payload="$(jq -n --arg kind "$kind" --arg title "$title" --arg body "$message" '{kind:$kind, title:$title, body:$body}')"
  fi
  response="$(call POST /api/agenda/items "$payload")"
  if (( json )); then printf '%s\n' "$response" | jq .; else printf '%s\n' "$response" | jq -r .item.ordinal; fi
}

cmd_show() {
  local n="" json=0 binding response
  binding=$(mandible_bind_arguments "agenda.show" '{"n":{"position":0},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  response="$(call GET "/api/agenda/items/$(urlencode "$n")")"
  if (( json )); then printf '%s\n' "$response" | jq .; return; fi
  printf '%s\n' "$response" | jq -r "(.item | $ITEM_JQ), (.submissions[]? | $SUBMISSION_JQ), (.moves[]? | $MOVE_JQ)"
}

cmd_edit() {
  local n="" kind="" title="" message="" json=0 binding payload arg
  local -a fields=()
  binding=$(mandible_bind_arguments "agenda.edit" '{"n":{"position":0},"kind":{"option":"kind"},"title":{"option":"title"},"message":{"option":["m","message"]},"json":{"option":"json","constant":"1"}}' "$@") || return $?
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
  print_item "$json" "$(call PATCH "/api/agenda/items/$(urlencode "$n")" "$payload")"
}

cmd_close() {
  local n="" outcome="" json=0 binding
  binding=$(mandible_bind_arguments "agenda.close" '{"n":{"position":0},"outcome":{"option":"outcome"},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  print_item "$json" "$(call POST "/api/agenda/items/$(urlencode "$n")/close" "$(jq -n --arg outcome "$outcome" '{outcome:$outcome}')")"
}

cmd_pin() {
  local action="$1" n="" json=0 binding
  shift
  binding=$(mandible_bind_arguments "agenda.$action" '{"n":{"position":0},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  print_item "$json" "$(call POST "/api/agenda/items/$(urlencode "$n")/$action" "{}")"
}

cmd_reopen() {
  local n="" json=0 binding
  binding=$(mandible_bind_arguments "agenda.reopen" '{"n":{"position":0},"json":{"option":"json","constant":"1"}}' "$@") || return $?
  eval "$binding"
  print_item "$json" "$(call POST "/api/agenda/items/$(urlencode "$n")/reopen" "{}")"
}

# Prints a take's or hand's response: each moved item's old and new place, the agenda and its holder, then its rules in full.
print_transfer() {
  local json="$1" response="$2"
  if (( json )); then printf '%s\n' "$response" | jq .; return; fi
  printf '%s\n' "$response" | jq -r "$RULE_JQ"'
    (.moved[] | "item \(.from.ordinal) of agenda \(.from.agenda_id) -> item \(.item.ordinal)\t\(.item.title)"),
    "agenda \(.agenda.id)\(if .agenda.name then " (\(.agenda.name)\(if .agenda.signed then ", signed" else "" end))" else "" end), held by \(if .agenda.holder then "\(.agenda.holder.provider):\(.agenda.holder.provider_session_id)" else "no session" end)",
    (if (.rules | length) > 0 then "", "Rules, in force until the user withdraws them:", (.rules[] | rule_text) else empty end)'
}

cmd_take() {
  local named="" signed=0 json=0 binding payload
  local -a targets=()
  binding=$(mandible_bind_arguments "agenda.take" '{"named":{"option":"named"},"signed":{"option":"signed","constant":"1"},"json":{"option":"json","constant":"1"},"targets":{"rest":0}}' "$@") || return $?
  eval "$binding"
  if [[ -n "$named" ]]; then payload="$(jq -n --arg named "$named" --argjson signed "$signed" '{named:$named} + (if $signed == 1 then {signed:true} else {} end)')"
  else payload="$(jq -n '{targets:$ARGS.positional}' --args ${targets[@]+"${targets[@]}"})"; fi
  print_transfer "$json" "$(call POST /api/agenda/take "$payload")"
}

cmd_hand() {
  local to="" json=0 binding
  local -a items=()
  binding=$(mandible_bind_arguments "agenda.hand" '{"to":{"option":"to"},"json":{"option":"json","constant":"1"},"items":{"rest":0}}' "$@") || return $?
  eval "$binding"
  print_transfer "$json" "$(call POST /api/agenda/hand "$(jq -n --arg to "$to" '{to:$to, items:$ARGS.positional}' --args ${items[@]+"${items[@]}"})")"
}

case "${1:-}" in
  -h|--help|help) mandible_command_help agenda ;;
  url) shift; cmd_url "$@" ;;
  add) shift; cmd_add "$@" ;;
  show) shift; cmd_show "$@" ;;
  edit) shift; cmd_edit "$@" ;;
  close) shift; cmd_close "$@" ;;
  reopen) shift; cmd_reopen "$@" ;;
  pin|unpin) cmd_pin "$@" ;;
  take) shift; cmd_take "$@" ;;
  hand) shift; cmd_hand "$@" ;;
  *) cmd_agenda "$@" ;;
esac
