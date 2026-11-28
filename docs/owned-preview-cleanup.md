# Preview output lifetime

A preview run records its canonical project, delivery work unit, instance, root
identity and owned output paths in `metadata.json` before acquiring a worktree,
building or producing a snapshot. A run ID is distinct from branch-derived
instance identity and candidate generation. Setup returns `{root, runId}` as its
exact handle and a compact receipt path.
The owner file uses `mandible-owned-run@1`. Lifecycle operations serialize on one
sibling lock; an interrupted lock requires inspection of its recorded process.
Missing or old ownership metadata never grants cleanup permission.

On the protected checkout, the launcher selects the only linked `integration/*` branch with one active work unit. When several are available, pass `--branch` to choose. Starting a new integration preview without an existing owning branch requires the owning project and work unit.

Seed output is generated and disposable until the daemon is made writable.
Ordinary writable previews may contain unique ledger, document, preferences and
managed artifact bytes. Process exit, age, a newer snapshot and a code merge do
not dispose of those bytes. Cleanup preserves them and reports the owner action.
Automated fixtures may explicitly declare their mutations disposable with
`--disposable-fixture`; ordinary previews never acquire that flag automatically.

The launcher installs the pinned Bun version through `scripts/bun-runtime.sh`, uses frozen `bun.lock` installation with clonefile storage, and builds and launches with that runtime. Shared/symlinked `node_modules` is refused.

The preview space policy `mandible-preview-space@2` (`scripts/preview-space-policy.mjs`) keeps a free-space floor of the larger of 4 GiB and 5% of the volume's capacity. Before building, the launcher bounds this preview's requirement by its inputs: the source ledger and its WAL, the source conversation-structure cache and its WAL, and a 128 MiB margin. It refuses when the volume's available space minus that bound would fall below the floor. A refusal lists the existing preview roots and their sizes. Other previews count only through the free space they occupy; there is no shared byte ceiling. The admitted bound and floor are recorded in the run's allocation metadata.

Each projection stage checks the same floor against the volume's current free space before writing, and is bounded by its own input: the projected ledger by the source ledger's size, and the projected conversation cache by the source cache's size. A stage that outgrows its input fails with a message naming that bound rather than free space. These are allocation limits, never deletion permission. Existing protected or unowned material is preserved; when it prevents allocation, the refusal says so.

The ledger projection copies conversations from the last seven days, starred, pinned or active-session conversations, the newest per source and project, those referenced by ledger entities, and their parent closure. Tables that reference a conversation with `ON DELETE CASCADE`, directly or through another such table (such as `conversation_sources` and `conversation_source_versions`), are owned by it: their rows follow the selection instead of pinning conversations into it.

Inspect the exact run, stop it while retaining data, or refresh its candidate:

```sh
bun run iab-preview -- status --root /absolute/preview/root --run-id <run-id> --json
bun run iab-preview -- stop --root /absolute/preview/root --run-id <run-id> --revision 3 --json
bun run iab-preview -- refresh --root /absolute/preview/root --run-id <run-id> --revision 5 --json
```

Live mutations require the revision returned by status. Stop validates the
recorded process lifetime, executable, working directory, PID file and serving
instance before signaling. It also retires the registration and reconciles the
gateway, so another process cannot inherit traffic merely by reusing the port.
Stop does not dispose of copied ledger or native profile data.

Resolve owning work and tear down the exact run:

```sh
bun run iab-preview -- teardown --root /absolute/preview/root --run-id <run-id> \
  --revision 3 --outcome accepted --converged \
  --disposition transferred --destination /absolute/accepted/material \
  --transfer-reference artifact-version:accepted-version \
  --summary 'Accepted output and verification result' --json
```

Accepted delivery requires completed convergence. `assessed` is a completed
premerge check, not accepted delivery. `failed` and `abandoned` are terminal owner
verdicts. Transfer checks the exact interactive files, including database WAL,
managed files and link bytes, against already materialized intended output named by its established Git or Mandible
custody reference outside
the cleanup root. It does not copy a preview into an indefinite archive or merge
preview ledger edits into production. Explicit owner discard uses
`--disposition discard`; unresolved interactive material blocks finalization.

An investigation names its need and delivery work-unit owner and has a review
deadline within seven days:

```sh
bun run iab-preview -- finalize --root /absolute/preview/root --run-id <run-id> \
  --revision 3 --outcome investigating --review-by 2026-10-06T18:00:00Z \
  --summary 'Reproduce the failed interaction' --json
```

Until that deadline the run is pre-acceptance work. On expiry, an apply pass saves
a compact failure outcome and reclaims only generated material after consumer
checks; unresolved interactive edits remain an actionable owner item. Retention
beyond accepted delivery requires an explicit project-instruction exception.

Finalization saves a compact outcome in the sibling `.receipts/` directory before
unlinking outputs. Cleanup verifies root identity, metadata revision, terminal
outcome, receipt, file identities and interactive hashes, and refuses active PIDs,
occupied ports, registered services that can respawn, or failed open-file
inspection. Links are enumerated as links; cleanup never follows their targets.
Only enumerated disposed children are removed. Unknown files keep the directory
and owner record for recovery. A partial cleanup retries remaining paths without
repeating publication, transfer or merge.

`finalize` delegates to the same teardown. Teardown records intent before
stopping children, preventing further native acquisition. Native associations
reserve their owned run ID before build or spawn, and publish only for the
unchanged parent candidate. Stopped native build/profile material remains
associated until terminal cleanup. A stopped exact child can be reacquired for
rebuild while retaining its warm Cargo target and profile. Lock order is parent
preview, native child, installation gateway.

Registration updates compare the complete installed tuple and durable run
binding. One installation lock covers mutation, reading the latest full registry,
rendering and applying the gateway configuration through `local-runtime`.
Unrelated rows remain intact. A reload failure retains a pending retirement;
after inspection, retry with the current metadata revision. No production daemon
restart or gateway shutdown is needed to retire a preview.

Repeat completed teardown with its original root/run ID to resolve the compact
receipt after the root is removed. A later run at that path is a different run
and remains untouched. Receipts retain candidate identity, native associations,
runtime retirement and worktree custody. Borrowed worktrees remain with their
owner. Newly acquired worktrees remain retained while the delivery work unit
is unresolved; subsequent worktree disposition uses `wt`.

A merge request can declare the teardown of the preview on a branch it lands
(`mandible auth request ... --teardown-preview <branch>`). Once the merge is
live, the daemon runs the same teardown for the run that branch's root records,
selected under its lifecycle lock, as `accepted`, converged and `discard`. It
leaves the worktree, and the receipt's worktree disposition names the merge
finalizer, which removes the landed branch and its worktree after the teardown.
The manual `teardown` command keeps its worktree behaviour.

```sh
bun run iab-preview -- cleanup --apply --json
```

A pass examines at most 64 cache entries and yields between entries. Root-level
unowned snapshots and legacy preview directories remain preserved. No worktree,
conversation custody, historical artifact or backup reclamation occurs here.

Preview stdout and stderr use their own instance paths and the daemon's configured
rotation bounds: 16 MiB and five segments by default. Persisted operational-log
retention remains seven days by default and honors explicit settings. Shutdown
waits for in-flight retention before closing its database. Startup never performs
blocking `VACUUM`.

Reports count apparent bytes unlinked; they do not claim measured physical APFS
recovery. Compact receipts remain outside the removed intermediate root.

Co-Authored-By: Codex (GPT-5) <codex@openai.com>
Co-Authored-By: Codex (GPT) <codex@openai.com>
