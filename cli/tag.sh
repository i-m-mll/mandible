#!/usr/bin/env bash
# mandible tag: add, remove, list, and merge tags on any taggable entity.

set -euo pipefail

MANDIBLE_CLI_DIR="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd)}"
source "$MANDIBLE_CLI_DIR/api.sh"
source "$MANDIBLE_CLI_DIR/tag-notice.sh"
mandible_prepare_syntax_runtime || exit $?

fail() {
  printf 'mandible tag: %s\n' "$1" >&2
  exit "${2:-2}"
}

# The entity ref a command names: its <ref> argument, or with --current the
# conversation of the executing agent.
tag_target() {
  local ref="$1" current="$2" agent
  if (( current )); then
    [[ -z "$ref" ]] || fail "use a ref or --current, not both"
    agent="$(api_current_agent_ref)"
    [[ -n "$agent" ]] || fail "--current requires exact executing agent identity"
    printf 'conversation:%s\n' "$agent"
    return
  fi
  [[ -n "$ref" ]] || fail "a ref or --current is required"
  printf '%s\n' "$ref"
}

print_entity_tags() {
  local label="$1"
  jq -r --arg label "$label" '
    "\($label): " + (if (.tags | length) == 0 then "-" else
      ([.own[]] + [.inherited[] | "\(.tag) (inherited from \([.from[] | "\(.kind):\(.id)"] | join(", ")))"] | join(", "))
    end)'
}

cmd_set() {
  local operation="$1"; shift
  local ref="" current=0 json=0 present payload response
  local -a tags=()
  local binding
  binding=$(mandible_bind_arguments "tag.$operation" '{"current":{"option":"current","constant":"1"},"json":{"option":"json","constant":"1"},"ref":{"position":0,"unlessOption":"current"},"tags":[{"rest":0,"whenOption":"current"},{"rest":1}]}' "$@") || return $?
  eval "$binding"
  (( ${#tags[@]} > 0 )) || fail "at least one tag is required"
  ref="$(tag_target "$ref" "$current")"
  [[ "$operation" == "add" ]] && present=true || present=false
  payload="$(printf '%s\n' "${tags[@]}" | jq -Rsc --arg ref "$ref" --argjson present "$present" \
    '{ref:$ref, tags:(split("\n")[:-1]), present:$present}')"
  response="$(api_send POST "/api/tags" "$payload")" || return $?
  if (( json )); then
    printf '%s\n' "$response" | jq .
    printf '%s\n' "$response" | jq '.writes' | mandible_tag_report >/dev/null
  else
    printf '%s\n' "$response" | print_entity_tags "$ref"
    printf '%s\n' "$response" | jq '.writes' | mandible_tag_report
  fi
}

cmd_list() {
  local ref="" current=0 json=0 response
  local binding
  binding=$(mandible_bind_arguments "tag.list" '{"current":{"option":"current","constant":"1"},"json":{"option":"json","constant":"1"},"ref":{"position":0,"unlessOption":"current"}}' "$@") || return $?
  eval "$binding"
  if [[ -n "$ref" ]] || (( current )); then
    ref="$(tag_target "$ref" "$current")"
    response="$(api_get "/api/tags?ref=$(urlencode "$ref")")" || return $?
    if (( json )); then printf '%s\n' "$response" | jq .; else printf '%s\n' "$response" | print_entity_tags "$ref"; fi
    return
  fi
  response="$(api_get "/api/tags")" || return $?
  if (( json )); then
    printf '%s\n' "$response" | jq .
  else
    printf '%s\n' "$response" | jq -r '.tags[] | "\(.count)\t\(.tag)"'
  fi
}

cmd_merge() {
  local from="" into="" json=0 payload response
  local binding
  binding=$(mandible_bind_arguments "tag.merge" '{"json":{"option":"json","constant":"1"},"from":{"position":0},"into":{"position":1}}' "$@") || return $?
  eval "$binding"
  [[ -n "$from" && -n "$into" ]] || fail "Usage: $(mandible_command_syntax tag.merge)"
  payload="$(jq -nc --arg from "$from" --arg into "$into" '{from:$from, into:$into}')"
  response="$(api_send POST "/api/tags/merge" "$payload")" || return $?
  if (( json )); then
    printf '%s\n' "$response" | jq .
  else
    printf '%s\n' "$response" | jq -r '"Merged \(.from) into \(.into) on \(.entities | length) entities; \(.from) now resolves to \(.into)."'
  fi
}

command="${1:-}"
case "$command" in
  ""|-h|--help|help) mandible_command_help tag; [[ -n "$command" ]] || exit 1; exit 0 ;;
esac
shift

case "$command" in
  add|rm) cmd_set "$command" "$@" ;;
  list) cmd_list "$@" ;;
  merge) cmd_merge "$@" ;;
  *) fail "unknown subcommand '$command'" ;;
esac
