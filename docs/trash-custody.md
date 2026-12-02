# Trash custody and ignored files

`mandible trash create` removes a branch and its worktree into reversible custody. Tracked and untracked changes go into the snapshot commit under `refs/mandible/trash/<id>`, which restore makes the branch tip.

Every post-merge branch removal goes through the same routine with `--merged-into <target>`; its one caller is the daemon's merge finalizer (actor `merge-finalizer`, see [Merged-branch removal](features/auth-queue.mdx#merged-branch-removal)). The service first proves the branch is merged into the target or tree-equivalent to it, and refuses otherwise. A proven branch whose worktree has no tracked or untracked changes and no kept ignored files is removed outright: no entry and no refs are created, and the response says `"result": "removed"`. Otherwise the response says `"result": "trashed"` with the entry. A refusal answers with `"result": "refused"` and removes nothing.

Create, restore and GC run one at a time within a project, and never wait on another project's.

Removal renames the worktree into `<git-common-dir>/mandible-removing/<id>` before Git touches it. The rename is the commit point: if it fails, nothing has changed, and the service answers `removal_refused` with the cause in its message. Git then removes only the worktree's admin entry, since its path is gone; if Git refuses (for example, the worktree is locked), the directory is renamed back and the answer is again `removal_refused`. A refusal creates no trash entry and keeps no refs, so a retry starts clean. Next the branch ref is deleted against its recorded oid; a failure there, or a failed rename back, leaves the entry `remove_failed`.

The service returns once the branch ref is gone; it does not wait for the staged files to be deleted. A background job per checkout deletes everything under `mandible-removing/` except a staging whose removal has not committed, off the event loop. A later removal in that checkout joins the running job. A path the job cannot delete, for example one a process keeps writing into, does not fail the removal. Whatever remains, including the rest of a deletion the daemon was killed in the middle of, is deleted by the job that the next removal in that checkout, the next candidate acceptance run, or the next GC pass starts. Candidate acceptance stages its checkout's build outputs into the same directory.

Ignored files are classified before anything is removed:

- **Skipped:** symlinks, which hold no unique bytes (shared links are symlinks), Mandible's root-level `.issue` helper file, whose facts live in the work-unit ledger, and directories named on the rebuildable list, matched by name at any depth and never descended into.
- **Kept:** every other ignored file, when their total size is at or under the limit. They are stored as a parentless commit under `refs/mandible/trash-ignored/<id>`, separate from the snapshot, so they never become tracked content or history on the branch. `mandible trash restore --worktree-path` writes them back byte for byte as untracked, ignored files. GC deletes this ref with the snapshot ref.
- **Refused:** when the kept files exceed the limit, or an ignored directory holds a nested repository (`.git`), create fails with `ignored_files_refused`. It names the largest files (up to 50), the total size and the limit, and removes nothing.

The entry's `outcome.ignored` records `kept`, `skipped` and `refused` counts, `kept_bytes`, `limit_bytes`, up to 50 `kept_paths`, and the custody `ref` and `oid`.

## Repository maintenance

Mandible writes to repositories with plumbing, so `git gc --auto` never runs there. On the approvals queue's idle tick, the daemon runs `git maintenance run --task=commit-graph --task=loose-objects --task=incremental-repack` in one registered checkout, as a detached, low-priority child process, with at most one pass at a time. A pass still running after 30 minutes is logged once as `repo_maintenance_overdue` and no longer keeps other repositories' passes from starting; it is never killed. A checkout is due when no pass has started there in the last hour and its refs changed since its last completed pass. No pass starts in a repository while a trash create or restore or an auth-request execution runs there. A pass already running is left to finish: these tasks share no lock with merge, worktree or ref operations, and stopping one would leave a partial pack that only `gc` or `prune` deletes. None of these tasks deletes unreachable objects, so `refs/mandible/*` custody is unaffected; Mandible never runs `gc` or `prune`. Git silently skips maintenance while `objects/maintenance.lock` exists, so a lock older than 24 hours is removed before the pass and logged as `repo_maintenance_stale_lock_removed`.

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
