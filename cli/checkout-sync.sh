#!/usr/bin/env bash
# Move a protected checkout from <base> to <target> without touching the
# owner's local edits, or predict whether that move would succeed.
#
# Usage: checkout-sync.sh check|apply|verify <checkout> <base> <target>
#
# <base> and <target> are commit or tree ids; <base> may be Git's null id for
# an unborn branch. The rule (issue 860330d) is Git's two-tree merge
# (`git read-tree -m -u`), which keeps a local edit of any path the move does
# not change, with two refinements:
#   - the index must equal <base>: staged changes block;
#   - a path the move changes whose state on disk already equals <target>
#     (edited, added or deleted to match) is adopted as it is.
# Any other local edit of a path the move changes blocks it.
#
# check:  exit 0 when apply would succeed; exit 1 and print each blocking path,
#         why it blocks and how to clear it. Only the index stat cache may be
#         refreshed.
# apply:  perform the move. Exit 1, changing nothing, when check would refuse.
# verify: exit 0 when the index is <target> and no path the move changes
#         differs on disk from <target>; exit 1 naming the paths that do.
#
# Every mode prints, on stderr, the local edits it leaves in place.
set -u
set -o pipefail

[[ $# -eq 4 && $1 =~ ^(check|apply|verify)$ ]] || {
  printf 'Usage: checkout-sync.sh check|apply|verify <checkout> <base> <target>\n' >&2
  exit 2
}
mode=$1
checkout=$2
base=$3
target=$4
g() { GIT_OPTIONAL_LOCKS=0 git -C "$checkout" "$@"; }
[[ ! $base =~ ^0+$ ]] || base=$(g hash-object -t tree /dev/null)
base_tree=$(g rev-parse --verify "${base}^{tree}") || exit 2
target_tree=$(g rev-parse --verify "${target}^{tree}") || exit 2

if ! refresh_output=$(g update-index -q --refresh 2>&1); then
  printf 'Checkout %s index refresh failed: %s\n' "$checkout" "$refresh_output"
  exit 1
fi

changed=$(g diff --name-only --no-renames "$base_tree" "$target_tree" | LC_ALL=C sort -u)
is_changed() { grep -qxF -- "$1" <<<"$changed"; }
is_adopted() { local a; for a in ${adopted[@]+"${adopted[@]}"}; do [[ $a == "$1" ]] && return 0; done; return 1; }

report_left_in_place() {
  local path kept=()
  while IFS= read -r path; do
    [[ -n "$path" ]] && ! is_changed "$path" && kept+=("$path")
  done < <(g diff --name-only --no-renames --ignore-submodules=all)
  (( ${#kept[@]} == 0 )) && return 0
  printf 'Local edits left in place (the merge does not change them):\n' >&2
  printf '  %s\n' "${kept[@]}" >&2
}

if [[ $mode == verify ]]; then
  differing=()
  [[ "$(g write-tree 2>/dev/null)" == "$target_tree" ]] || differing+=("(index is not the merged tree)")
  while IFS= read -r path; do
    [[ -n "$path" ]] && is_changed "$path" && differing+=("$path")
  done < <(g diff --name-only --no-renames --ignore-submodules=none)
  if (( ${#differing[@]} )); then
    printf 'Checkout %s differs from %s at paths the merge changed:\n' "$checkout" "${target:0:10}"
    printf '  %s\n' "${differing[@]}"
    exit 1
  fi
  report_left_in_place
  exit 0
fi

staged=$(g diff-index --cached --name-only --no-renames "$base_tree")
if [[ -n "$staged" ]]; then
  printf 'Checkout %s cannot be synced from %s to %s.\n' "$checkout" "${base:0:10}" "${target:0:10}"
  printf 'Blocking paths:\n'
  while IFS= read -r path; do printf '  %s: staged change; the index must equal %s\n' "$path" "${base:0:10}"; done <<<"$staged"
  printf 'To clear them:\n'
  printf '  unstage them (git -C %q restore --staged -- <path>), or commit them on a branch\n' "$checkout"
  exit 1
fi

# The tree entry ("<mode> <type> <oid>") of a path, or nothing when absent.
entry() { g ls-tree --full-tree "$1" -- "$2" | sed -n '1s/\t.*//p'; }

matches_target() {
  local path=$1 want mode oid file="$checkout/$1"
  want=$(entry "$target_tree" "$path")
  if [[ -z "$want" ]]; then
    [[ ! -e "$file" && ! -L "$file" ]]
    return
  fi
  read -r mode _ oid <<<"$want"
  case "$mode" in
    120000) [[ -L "$file" ]] && [[ "$(readlink "$file" | tr -d '\n' | g hash-object --stdin)" == "$oid" ]] ;;
    100644|100755)
      [[ -f "$file" && ! -L "$file" ]] || return 1
      [[ "$(g hash-object -- "$path")" == "$oid" ]] || return 1
      [[ "$(g config --type=bool core.fileMode || echo true)" == false ]] && return 0
      if [[ $mode == 100755 ]]; then [[ -x "$file" ]]; else [[ ! -x "$file" ]]; fi ;;
    *) return 1 ;;
  esac
}

added=$(g diff --name-only --no-renames --diff-filter=A "$base_tree" "$target_tree")
untracked_added() {
  local path
  while IFS= read -r path; do
    [[ -n "$path" && ( -e "$checkout/$path" || -L "$checkout/$path" ) ]] || continue
    g ls-files --error-unmatch -- "$path" >/dev/null 2>&1 || printf '%s\n' "$path"
  done <<<"$added"
}
local_paths=$( { g diff --name-only --no-renames --ignore-submodules=all; untracked_added; } | LC_ALL=C sort -u)
flagged=$(g ls-files -v | sed -n 's/^[Sa-z] //p')
adopted=()
while IFS= read -r path; do
  [[ -n "$path" ]] && is_changed "$path" || continue
  grep -qxF -- "$path" <<<"$flagged" && continue
  matches_target "$path" && adopted+=("$path")
done <<<"$local_paths"

# The move Git performs: <target> with every adopted path held at <base>.
sync_tree=$target_tree
if (( ${#adopted[@]} )); then
  scratch=$(mktemp -d) || exit 2
  trap 'rm -rf "$scratch"' EXIT
  GIT_INDEX_FILE="$scratch/index" g read-tree "$target_tree" || exit 2
  for path in "${adopted[@]}"; do
    old=$(entry "$base_tree" "$path")
    if [[ -n "$old" ]]; then
      read -r m _ o <<<"$old"
      GIT_INDEX_FILE="$scratch/index" g update-index --add --cacheinfo "$m,$o,$path" || exit 2
    else
      GIT_INDEX_FILE="$scratch/index" g update-index --force-remove -- "$path" || exit 2
    fi
  done
  sync_tree=$(GIT_INDEX_FILE="$scratch/index" g write-tree) || exit 2
fi

if dry_run=$(g read-tree -m -u -n "$base_tree" "$sync_tree" 2>&1); then
  if [[ $mode == check ]]; then
    report_left_in_place
    exit 0
  fi
  if ! sync_error=$(g read-tree -m -u "$base_tree" "$sync_tree" 2>&1); then
    printf 'Checkout %s changed during the sync and was not moved: %s\n' "$checkout" "$sync_error"
    exit 1
  fi
  for path in ${adopted[@]+"${adopted[@]}"}; do
    new=$(entry "$target_tree" "$path")
    if [[ -n "$new" ]]; then
      read -r m _ o <<<"$new"
      g update-index --add --cacheinfo "$m,$o,$path" || exit 75
    else
      g update-index --force-remove -- "$path" || exit 75
    fi
  done
  g update-index -q --refresh >/dev/null 2>&1
  (( ${#adopted[@]} == 0 )) || printf 'Adopted as already merged: %s\n' "${adopted[*]}" >&2
  report_left_in_place
  exit 0
fi

blockers=()
fixes=()

flag_differs() {
  local path=$1 staged_oid
  [[ -f "$checkout/$path" ]] || return 0
  staged_oid=$(g rev-parse --verify --quiet ":$path") || return 0
  [[ "$(g hash-object -- "$path")" != "$staged_oid" ]]
}

while IFS= read -r line; do
  [[ -n "$line" ]] || continue
  tag=${line%% *}
  path=${line#* }
  is_changed "$path" || continue
  flag_differs "$path" || continue
  if [[ "$tag" == S ]]; then
    blockers+=("$path: marked skip-worktree and differs on disk, and the merge changes it")
    fixes+=("git -C '$checkout' update-index --no-skip-worktree -- '$path', then commit, stash, or discard that change")
  else
    blockers+=("$path: marked assume-unchanged and differs on disk, and the merge changes it")
    fixes+=("git -C '$checkout' update-index --no-assume-unchanged -- '$path', then commit, stash, or discard that change")
  fi
done < <(g ls-files -v | grep -E '^(S|[a-z]) ')

while IFS= read -r path; do
  [[ -n "$path" ]] && is_changed "$path" && ! is_adopted "$path" || continue
  blockers+=("$path: has uncommitted changes, and the merge changes it")
  fixes+=("commit, stash, or discard the change to '$path', or make it equal to the merged file")
done < <(g diff --name-only --no-renames)

while IFS= read -r path; do
  [[ -n "$path" ]] && ! is_adopted "$path" || continue
  blockers+=("$path: untracked file where the merge adds a different one")
  fixes+=("move or delete '$checkout/$path'")
done < <(untracked_added)

printf 'Checkout %s cannot be synced from %s to %s.\n' "$checkout" "${base:0:10}" "${target:0:10}"
if (( ${#blockers[@]} == 0 )); then
  printf 'git refused the sync: %s\n' "$dry_run"
  exit 1
fi
printf 'Blocking paths:\n'
printf '  %s\n' "${blockers[@]}"
printf 'To clear them:\n'
printf '  %s\n' "${fixes[@]}"
exit 1
