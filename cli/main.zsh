#!/usr/bin/env zsh
# mandible — unified CLI for the Mandible daemon
#
# Usage: mandible <command> [args...]
#
# Commands:
#   wrap [--app NAME] -- <cmd>      Session lifecycle wrapper
#   task <description>               Set session task status
#   reminder <subcommand>            Create, show, list, and cancel reminders
#   tag <subcommand>                 Add, remove, list, and merge tags on any taggable entity
#   message <subcommand>             Send, inspect, and list messages between agents
#   overview [<subcommand>]          The calling session's overview: link, approvals, reminders, items
#   issue <subcommand>               Issue operations (close, comment, show, refs, markdown)
#   changes --project <ref>          Read the bounded ledger change feed
#   umbrella status <id>             Print coordinator fact packet
#   description <subcommand>         Alias for issue description operations
#   request merge <branch> [opts]    Submit a merge request
#   request <kind> --command ...     Submit a force-push, branch-delete, config-change or data-delete request
#   request list|show|watch [opts]   List, show or wait for requests
#   request action <subcommand>      Manage staged request actions
#   request check [opts]             Check queued merge independence and approval gate
#   request target <branch>          Is <branch> a landing target (exit 0 yes, 1 no, 2 cannot tell)
#   request withdraw <id> --reason ... --expected-revision N --expected-custody-generation N
#   request approve <id> --revision N  Approve a request as the operator (Touch ID for merges)
#   request deliver <branch> [opts]  Operator's one-command delivery: request, approve, merge
#   commit -m <message>              Operator's direct commit of staged changes to a protected branch
#   commit-message check -m|-F ...   Check a commit message against the commit subject rule
#   request candidate-repair inspect|apply <id> [opts]
#   request replay-archives <id>     Replay Codex archive attempts
#   request acceptance run|show <id> Run or show candidate acceptance of a self-update
#   request retry-convergence <id>   Retry failed convergence hooks without merging
#   request handoff status|recover|retire  Inspect, recover or retire the runtime handoff
#   request land <branch> [opts]     Execute an approved merge (run by the daemon)
#   logs <subcommand>                Inspect source logs and retained daemon telemetry
#   conversations <subcommand>       Inspect DB-backed conversations
#   db <subcommand>                  Read-only SQL over the live ledger database
#   artifact <subcommand>            Register, resolve, link, and check artifacts
#   briefing create <version-ref>    Create a Briefing from one exact artifact version
#   briefing rename <briefing-ref>   Rename an existing Briefing in place
#   briefing describe <briefing-ref> Set or clear a Briefing description
#   briefing archive|restore <ref>   Hide or restore a Briefing organizationally
#   briefing bundle <subcommand>     Create, add to, replace, rename, and show review bundles
#   space <subcommand>               Authored organizing surfaces (create, items, edges, seed)
#   project <subcommand>             Canonical project registry (list, show, add, audit, repair)
#   user <subcommand>                User registry (setup, list, show, credential, token, binding)
#   credential redact <id>           Mask a leaked credential in stored transcripts
#   claude-integration <subcommand>  Install/uninstall Claude hook and statusline integration
#   instructions <subcommand>        Install or diff the Mandible instruction fragment
#   work-unit <subcommand>           Policy-free work-unit lifecycle client
#   trash <subcommand>               Reversible branch/worktree trash custody
#   issue-file <subcommand>          Read/write the .issue helper file
#   help                             Show this help

set -euo pipefail

export GIT_OPTIONAL_LOCKS=0

# Resolve script's own directory robustly — no realpath (not standard on macOS)
export MANDIBLE_CLI_DIR="$(cd "$(dirname "$0")" && pwd -P)"
case "${1:-}" in
  auth)
    # Ledger text and transcripts keep showing `mandible auth`; name the command that replaced it and run nothing.
    verb=${2:-}
    case $verb in
      request)
        verb=merge
        for (( i = 3; i <= $#; i++ )); do
          case ${@[i]} in --type) verb=${@[i+1]:-merge} ;; --type=*) verb=${@[i]#--type=} ;; esac
        done ;;
      merge) verb=land ;;
    esac
    print -ru2 -- "mandible auth is now mandible request: use \`mandible request${verb:+ $verb}\`"
    exit 2 ;;
  hook)
    shift
    case "${1:-}" in
      session-start|session-end|subagent-start|subagent-stop) hook=$1; shift; exec "$MANDIBLE_CLI_DIR/../hooks/$hook.sh" "$@" ;;
      ingest-nudge|notification|statusline) hook=$1; shift; exec "$MANDIBLE_CLI_DIR/hooks/mandible-claude-$hook.sh" "$@" ;;
      *) echo "Usage: mandible hook <pre-tool-use|ingest-nudge|notification|statusline|session-execution|notices|session-start|session-end|subagent-start|subagent-stop>" >&2; exit 2 ;;
    esac ;;
esac
source "$MANDIBLE_CLI_DIR/canonical-origin.sh"
export MANDIBLE_PORT="${MANDIBLE_PORT:-$MANDIBLE_DEFAULT_BACKEND_PORT}"
# api.sh selects the private socket when no transport was explicitly chosen.
source "$MANDIBLE_CLI_DIR/api.sh" --mandible-api-definitions-only
# Every subcommand inherits the caller's own identity, never a parent agent's.
api_scope_inherited_identity
api_cleanup_temp_files

usage() {
  mandible_command_help
}

case "${1:-}" in
  identity)
    if [[ "${2:-}" != exec || "${3:-}" != -- || $# -lt 4 ]]; then
      printf 'Usage: mandible identity exec -- <command> [args...]\n' >&2; exit 2
    fi
    shift 3
    context=$(api_execution_context_json)
    if [[ "$context" != null || "${MANDIBLE_EXECUTION_CONTEXT+x}" ]]; then
      export MANDIBLE_EXECUTION_CONTEXT="$context" MANDIBLE_AGENT_REF="$(api_current_agent_ref)"
    else
      unset MANDIBLE_AGENT_REF
    fi
    mandible_leave_installed_runtime
    exec "$@" ;;
  settings)
    if [[ $# != 2 || "${2:-}" != read ]]; then
      mandible_command_help settings >&2; exit 2
    fi
    api_ensure_temp_root
    api_get /api/settings ;;
  wrap)    shift; exec "$MANDIBLE_CLI_DIR/wrap.sh" "$@" ;;
  task)    shift; exec "$MANDIBLE_CLI_DIR/task.sh" "$@" ;;
  reminder) shift; exec "$MANDIBLE_CLI_DIR/reminder.sh" "$@" ;;
  tag)     shift; exec "$MANDIBLE_CLI_DIR/tag.sh" "$@" ;;
  message) shift; exec "$MANDIBLE_CLI_DIR/message.sh" "$@" ;;
  overview) shift; exec "$MANDIBLE_CLI_DIR/overview.sh" "$@" ;;
  issue)   shift; exec "$MANDIBLE_CLI_DIR/issue.sh" "$@" ;;
  changes) shift; exec "$MANDIBLE_CLI_DIR/changes.sh" "$@" ;;
  umbrella) shift; exec "$MANDIBLE_CLI_DIR/umbrella.sh" "$@" ;;
  description) shift; exec "$MANDIBLE_CLI_DIR/issue.sh" description "$@" ;;
  commit)  shift; exec "$MANDIBLE_CLI_DIR/commit.sh" "$@" ;;
  commit-message) shift; exec "$MANDIBLE_CLI_DIR/commit-message.sh" "$@" ;;
  request)
    shift
    case "${1:-}" in
      ""|-h|--help|help) mandible_command_help request ;;
      merge|force-push|branch-delete|config-change|data-delete) exec "$MANDIBLE_CLI_DIR/request.sh" "$@" ;;
      list)    shift; exec "$MANDIBLE_CLI_DIR/request-list.sh" "$@" ;;
      show)    shift; exec "$MANDIBLE_CLI_DIR/request-show.sh" "$@" ;;
      watch)   shift; exec "$MANDIBLE_CLI_DIR/request-watch.sh" "$@" ;;
      review)
        case "${2:-}" in
          show|approval|reply|address) shift; exec "$MANDIBLE_CLI_DIR/request-review.sh" "$@" ;;
          ""|-h|--help|help) mandible_command_help request review ;;
          *) mandible_command_help request review >&2; exit 2 ;;
        esac ;;
      action)  shift; exec "$MANDIBLE_CLI_DIR/request-action.sh" "$@" ;;
      check)   shift; exec "$MANDIBLE_CLI_DIR/request-check.sh" "$@" ;;
      responsibility) shift; exec "$MANDIBLE_CLI_DIR/request-responsibility.sh" "$@" ;;
      withdraw) shift; exec "$MANDIBLE_CLI_DIR/request-withdraw.sh" "$@" ;;
      approve) shift; exec "$MANDIBLE_CLI_DIR/request-approve.sh" "$@" ;;
      deliver) shift; exec "$MANDIBLE_CLI_DIR/request-deliver.sh" "$@" ;;
      candidate-repair) shift; exec "$MANDIBLE_CLI_DIR/request-candidate-repair.sh" "$@" ;;
      replay-archives) shift; exec "$MANDIBLE_CLI_DIR/request-replay-archives.sh" "$@" ;;
      acceptance) shift; exec "$MANDIBLE_CLI_DIR/request-acceptance.sh" "$@" ;;
      retry-convergence) shift; exec "$MANDIBLE_CLI_DIR/request-retry-convergence.sh" "$@" ;;
      retire-delivery) shift; exec "$MANDIBLE_CLI_DIR/request-retire-delivery.sh" "$@" ;;
      handoff) shift; exec "$MANDIBLE_CLI_DIR/request-handoff.sh" "$@" ;;
      land)    shift; exec "$MANDIBLE_CLI_DIR/request-land.sh" "$@" ;;
      *) echo "Unknown request subcommand: ${1:-}" >&2; mandible_command_help request >&2; exit 1 ;;
    esac
    ;;
  logs)    shift; exec "$MANDIBLE_CLI_DIR/logs.sh" "$@" ;;
  conversation-recovery) shift; source "$MANDIBLE_CLI_DIR/command-syntax.sh"; exec "$(mandible_bun_runtime)" --no-install "$(mandible_cli_module cli/conversation-recovery)" "$@" ;;
  conversations) shift; exec "$MANDIBLE_CLI_DIR/conversations.sh" "$@" ;;
  db)      shift; exec "$MANDIBLE_CLI_DIR/db.sh" "$@" ;;
  artifact) shift; exec "$MANDIBLE_CLI_DIR/artifact.sh" "$@" ;;
  briefing) shift; exec "$MANDIBLE_CLI_DIR/briefing.sh" "$@" ;;
  review) shift; exec "$MANDIBLE_CLI_DIR/review.sh" "$@" ;;
  space) shift; exec "$MANDIBLE_CLI_DIR/space.sh" "$@" ;;
  project) shift; exec "$MANDIBLE_CLI_DIR/project.sh" "$@" ;;
  user) shift; exec "$MANDIBLE_CLI_DIR/user.sh" "$@" ;;
  credential) shift; exec "$MANDIBLE_CLI_DIR/credential.sh" "$@" ;;
  claude-integration) shift; exec "$MANDIBLE_CLI_DIR/claude-integration.sh" "$@" ;;
  instructions) shift; exec "$MANDIBLE_CLI_DIR/instructions.sh" "$@" ;;
  work-unit) shift; exec "$MANDIBLE_CLI_DIR/work-unit.sh" "$@" ;;
  trash) shift; exec "$MANDIBLE_CLI_DIR/trash.sh" "$@" ;;
  issue-file) shift; exec "$MANDIBLE_CLI_DIR/issue-file.sh" "$@" ;;
  help) shift; if (( $# )); then mandible_command_help "$@"; else usage; fi ;;
  -h|--help) usage ;;
  "") usage >&2; exit 1 ;;
  *) echo "Unknown command: $1" >&2; usage >&2; exit 1 ;;
esac
