# Preview lifetime

A preview either exists with its daemon running, or does not exist. Everything a launch creates belongs to the preview and is removed with it, including edits to its copied ledger and files added to its root later. Anything worth keeping belongs on the branch or in the ledger.

A launch records the preview's project, delivery work unit, instance and root identity in the root's `metadata.json` before it builds or copies data. Setup returns `{root, runId}` as the run's exact handle. A run ID is distinct from the branch-derived instance identity and from the candidate generation.

On the protected checkout, the launcher selects the only linked `integration/*` branch with one active work unit. When several are available, pass `--branch` to choose. Starting a new integration preview without an existing owning branch requires the owning project and work unit.

The launcher installs the pinned Bun version through `scripts/bun-runtime.sh`, uses frozen `bun.lock` installation with clonefile storage, and builds and launches with that runtime. Shared/symlinked `node_modules` is refused.

The preview space policy `mandible-preview-space@2` (`scripts/preview-space-policy.mjs`) keeps a free-space floor of the larger of 4 GiB and 5% of the volume's capacity. Before building, the launcher bounds this preview's requirement by its inputs: the source ledger and its WAL, the source conversation-structure cache and its WAL, and a 128 MiB margin. It refuses when the volume's available space minus that bound would fall below the floor. A refusal lists the existing preview roots and their sizes. Other previews count only through the free space they occupy; there is no shared byte ceiling. The admitted bound and floor are recorded in the run's allocation metadata.

Each projection stage checks the same floor against the volume's current free space before writing, and is bounded by its own input: the projected ledger by the source ledger's size, and the projected conversation cache by the source cache's size. A stage that outgrows its input fails with a message naming that bound rather than free space. These are allocation limits, never deletion permission. Existing protected or unowned material is preserved; when it prevents allocation, the refusal says so.

The ledger projection copies conversations from the last seven days, starred, pinned or active-session conversations, the newest per source and project, those referenced by ledger entities, and their parent closure. Tables that reference a conversation with `ON DELETE CASCADE`, directly or through another such table (such as `conversation_sources` and `conversation_source_versions`), are owned by it: their rows follow the selection instead of pinning conversations into it.

## Commands

```sh
bun run iab-preview -- status --root /absolute/preview/root --run-id <run-id> --json
bun run iab-preview -- refresh --root /absolute/preview/root --run-id <run-id> --revision 5 --json
bun run iab-preview -- discard --root /absolute/preview/root --run-id <run-id> --json
```

Refresh requires the revision that `status` returns, and that every native consumer has stopped. It builds first, so a failed build leaves the running preview as it was, then replaces the daemon and keeps the preview's data. A launch, or a refresh that has begun replacing the daemon, discards the preview if it fails. A launch that finds an interrupted preview, or one whose daemon has stopped, discards it and starts a new one.

## Discard

Discard removes:

- the preview's native children;
- its daemon process;
- its registration, binding and gateway route;
- its directory under `preview-authorities` in the Mandible home;
- its local-API socket and outbox;
- its whole root, whether or not a file was declared;
- its lock files.

It leaves the worktree. The command refuses a path that is not a direct entry of the preview cache, and a root whose metadata does not name the given run and the root's own file identity. Links are removed, never followed. A daemon is signalled only while its start time, command and working directory match the recorded launch. A recorded PID that another process has reused counts as stopped.

`metadata.json` goes last, so an interrupted discard can be repeated. A failed gateway reload leaves a pending binding, which the repeat completes. Discarding a root that no longer exists reports `absent`, and a later run at the same path is never selected. No production daemon restart is needed.

`scripts/preview-discard.mjs` holds the inspection and the removal. `withPreview(root, operation)` takes the root's lifecycle lock and passes the operation the preview's state (`absent`, `debris`, `stopped` or `running`) and its `discard()`. There is no other way to discard.

## Locking

Launch, refresh, status and discard hold the root's lifecycle lock from start to finish. None of them waits for another holder: a held lock rejects with code `PROCESS_LOCK_BUSY`, which means an operation is in progress. The lock is a kernel lock, so it is free once its holder dies. Its files are removed on release when the root does not exist. One permanent `.lock-namespace` pair in each directory guards that removal. The lock order is parent preview, native child, installation gateway.

Trashing a branch takes the same lock and refuses while a preview is recorded for that branch and worktree. Discarding the preview releases the branch.

Registration updates compare the complete installed tuple and the run's binding. One installation lock covers the mutation, reading the full registry, and rendering and applying the gateway configuration through `local-runtime`. Unrelated rows remain intact.

A merge request can declare the discard of the preview on a branch it lands (`mandible auth request ... --teardown-preview <branch>`). See [Declared preview teardown](features/auth-queue.mdx#declared-preview-teardown).

## Logs

Preview stdout and stderr use their own instance paths and the daemon's configured rotation bounds: 16 MiB and five segments by default. Persisted operational-log retention remains seven days by default and honors explicit settings. Shutdown waits for in-flight retention before closing its database. Startup never performs blocking `VACUUM`.
