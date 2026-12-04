# Tag write reporting shared by every command that writes tags.
#
# Source after api.sh. `mandible_tag_report` reads a JSON array of tag writes
# (`TagWrite` in src/tags/store.ts) on stdin: it prints to stdout each input an
# alias resolved, and to stderr the notice for each tag new to the vocabulary,
# with its nearest existing tags and the merge command for each.

mandible_tag_report() {
  local writes
  writes="$(cat)"
  printf '%s\n' "$writes" | jq -r '.[] | select(.alias != null) | "\(.alias) resolved to \(.tag)"'
  printf '%s\n' "$writes" | jq -r '
    .[] | select(.new_tag)
    | "New tag: \(.tag)",
      (if (.nearest | length) == 0 then empty
       else "Nearest existing tags; if one is what you meant, merge yours into it:",
         (.tag as $new | .nearest[] | "  \(.tag) (\(.count)): mandible tag merge \($new) \(.tag)")
       end)
  ' >&2
}

# Report the `tag_writes` of a create response. With --json the response is
# already the output, so only the notice on stderr remains.
mandible_report_created_tags() {
  local response="$1" json="${2:-0}"
  if (( json )); then
    printf '%s\n' "$response" | jq '.tag_writes // []' | mandible_tag_report >/dev/null
  else
    printf '%s\n' "$response" | jq '.tag_writes // []' | mandible_tag_report
  fi
}
