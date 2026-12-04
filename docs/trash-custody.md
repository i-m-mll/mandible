# Trash custody and ignored files

`mandible trash create` removes a branch and its worktree into reversible custody. Tracked and untracked changes go into the snapshot commit under `refs/mandible/trash/<id>`, which restore makes the branch tip.

Every post-merge branch removal goes through the same routine with `--merged-into <target>`; its one caller is the daemon's merge finalizer (actor `merge-finalizer`, see [Merged-branch removal](features/request-queue.mdx#merged-branch-removal)). The service first proves the branch is merged into the target or tree-equivalent to it, and refuses otherwise. A proven branch whose worktree has no tracked or untracked changes and no kept ignored files is removed outright: no entry and no refs are created, and the response says `"result": "removed"`. Otherwise the response says `"result": "trashed"` with the entry. A refusal answers with `"result": "refused"` and removes nothing.

Create, restore and GC run one at a time within a project, and never wait on another project's.

Removal renames the worktree into `<git-common-dir>/mandible-removing/<id>` before Git touches it. The rename is the commit point: if it fails, nothing has changed, and the service answers `removal_refused` with the cause in its message. Git then removes only the worktree's admin entry, since its path is gone; if Git refuses (for example, the worktree is locked), the directory is renamed back and the answer is again `removal_refused`. A refusal creates no trash entry and keeps no refs, so a retry starts clean. Next the branch ref is deleted against its recorded oid. A registered worktree whose path is already missing has nothing to snapshot: its admin entry is removed and the branch follows the normal path.

## Unfinished removals

An entry is inserted as `remove_failed` before anything is removed, with `last_error` null, and becomes `active` in the transaction that records the completed removal: the abandoned work units, the outcome, and `expires_at`, which counts the retention period from that moment. So `active` means the branch is gone, and `remove_failed` means custody is recorded but the removal is unfinished, whether a step failed (`last_error` says which) or the daemon stopped.

An unfinished removal is resumed from what Git shows now, under the same project serialization, maintenance pause, preview release and preview lifecycle lock as a new removal:

1. The branch is absent: the removal is finished.
2. The branch points at another commit than the entry's `original_oid`: the entry is cancelled.
3. The worktree exists: its tree is captured as a new removal would capture it and compared with the snapshot's tree. A path added or changed relative to the snapshot, or a kept ignored file whose bytes or mode are not in the entry's ignored custody, is work done since, and the entry is cancelled. Paths that are only missing are what an interrupted delete leaves: the worktree is removed and the branch ref deleted. A worktree that no snapshot can capture (an embedded repository, a dirty submodule, an advanced gitlink, or kept ignored files a new removal would refuse), or an entry whose ignored custody ref no longer matches its record, cancels the entry with the cause `worktree_unsnapshottable` and the refusal's code.
4. The worktree is registered but its path is missing, or there is no worktree: what is left is removed and the branch ref deleted.

A cancelled entry becomes `restored`, with `outcome.cancelled` naming the cause; its refs stay until its `expires_at`, as for any restored entry. Any other failure while resuming leaves the entry `remove_failed` with `last_error`. A finished entry's `outcome.worktree_removed` is true only when the removal had a worktree to remove.

`mandible trash create` on a branch with an unfinished entry resumes it. Without `checkout_root`, the checkout is the only one where the branch exists or that holds an unfinished entry for it; more than one is `ambiguous_checkout`, and nothing changes. After a cancel, the same call goes on to a new removal, which snapshots the worktree as it is now, or refuses as a new removal would, for example with `embedded_repository`. The trash GC pass resumes every unfinished entry as an inferred removal, so a preview in use on the branch holds it until a later pass; a cancel there leaves the branch and worktree untouched. A resume that fails is logged as `trash_resume_failed` and tried again on the next pass.

The service returns once the branch ref is gone; it does not wait for the staged files to be deleted. A background job per checkout deletes everything under `mandible-removing/` except a staging whose removal has not committed, off the event loop. A later removal in that checkout joins the running job. A path the job cannot delete, for example one a process keeps writing into, does not fail the removal. Whatever remains, including the rest of a deletion the daemon was killed in the middle of, is deleted by the job that the next removal in that checkout, the next candidate acceptance run, or the next GC pass starts. Candidate acceptance stages its checkout's build outputs into the same directory.

Ignored files are classified before anything is removed:

- **Skipped:** symlinks, which hold no unique bytes (shared links are symlinks), Mandible's root-level `.issue` helper file, whose facts live in the work-unit ledger, and directories named on the rebuildable list, matched by name at any depth and never descended into.
- **Kept:** every other ignored file, when their total size is at or under the limit. They are stored as a parentless commit under `refs/mandible/trash-ignored/<id>`, separate from the snapshot, so they never become tracked content or history on the branch. `mandible trash restore --worktree-path` writes them back byte for byte as untracked, ignored files. GC deletes this ref with the snapshot ref.
- **Refused:** when the kept files exceed the limit, or an ignored directory holds a nested repository (`.git`), create fails with `ignored_files_refused`. It names the largest files (up to 50), the total size and the limit, and removes nothing.

The entry's `outcome.ignored` records `kept`, `skipped` and `refused` counts, `kept_bytes`, `limit_bytes`, up to 50 `kept_paths`, and the custody `ref` and `oid`.

## Expiry

The GC pass runs 10 seconds after the daemon starts and then hourly. After resuming unfinished removals, it expires every entry past its `expires_at` that is not unfinished: it deletes the ignored-file ref and the snapshot ref, each only at its recorded oid, and records the entry `expired`. An entry whose snapshot ref is already absent is recorded `expired`; one whose ref points elsewhere is `gc_failed`.

## Repository maintenance

Mandible writes to repositories with plumbing, so `git gc --auto` never runs there. On the approval queue's 15-minute check, the daemon runs `git maintenance run --task=commit-graph --task=loose-objects --task=incremental-repack` in one registered checkout, as a detached, low-priority child process, with at most one pass at a time. A pass still running after 30 minutes is logged once as `repo_maintenance_overdue` and no longer keeps other repositories' passes from starting; it is never killed. A checkout is due when no pass has started there in the last hour and its refs changed since its last completed pass. No pass starts in a repository while a trash create or restore or a request execution runs there. A pass already running is left to finish: these tasks share no lock with merge, worktree or ref operations, and stopping one would leave a partial pack that only `gc` or `prune` deletes. None of these tasks deletes unreachable objects, so `refs/mandible/*` custody is unaffected; Mandible never runs `gc` or `prune`. Git silently skips maintenance while `objects/maintenance.lock` exists, so a lock older than 24 hours is removed before the pass and logged as `repo_maintenance_stale_lock_removed`.

## Repository configuration

The checkout root's `mandible.toml` or `.mandible.toml` may set:

```toml
[trash.ignored]
# Replaces the default list.
rebuildable_dirs = ["node_modules", ".venv"]
# Adds to the default list, or to rebuildable_dirs when both are set.
extra_rebuildable_dirs = ["coverage"]
# Largest total of unique ignored bytes trash keeps. Default 52428800 (50 MB).
max_preserved_bytes = 52428800
```

The default rebuildable list is `node_modules`, `.venv`, `venv`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `dist`, `build`, `.next`, `.turbo`, `target` and `.cache`. An invalid section fails create with `invalid_repo_config`.
