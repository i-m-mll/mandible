#!/usr/bin/env bash
# mandible commit-message check: apply the commit subject rule to a full commit
# message, without the daemon. Exit 0 valid, 1 refused with the reason on
# stderr, 2 usage.

set -euo pipefail
cli_dir="${MANDIBLE_CLI_DIR:-$(cd "$(dirname "$0")" && pwd -P)}"
source "$cli_dir/command-syntax.sh"
source "$cli_dir/commit-subject.sh"

[[ "${1:-}" == check ]] || { mandible_command_help commit-message >&2; exit 2; }
shift
message="" file="" message_set=""
binding=$(mandible_bind_main_arguments "commit-message.check" '{"message":{"option":["m","message"]},"file":{"option":["F","file"]},"message_set":[{"option":["m","message"],"constant":"1"},{"option":["F","file"],"constant":"1"}]}' "$@") || exit $?
eval "$binding"
[[ -n "$message_set" ]] || { mandible_command_help commit-message check >&2; exit 2; }
if [[ -n "$file" ]]; then
  if [[ "$file" == - ]]; then
    message=$(cat)
  else
    [[ -f "$file" ]] || { printf 'Error: %s is not a file.\n' "$file" >&2; exit 2; }
    message=$(<"$file")
  fi
fi
refusal=$(mandible_commit_message_refusal "$message") && exit 0
[[ -n "$refusal" ]] || refusal="the commit subject rule could not be applied."
printf 'Error: %s\n' "$refusal" >&2
exit 1
