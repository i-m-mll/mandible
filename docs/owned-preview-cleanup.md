# Preview lifetime

A preview either exists with its daemon running, or does not exist. Everything a launch creates belongs to the preview and is removed with it, including edits to its copied ledger and files added to its root later. Anything worth keeping belongs on the branch or in the ledger. A preview that is not in use is discarded without anyone deciding it.

## Retention

`scripts/preview-retention.mjs` holds the one function that decides whether a preview is kept. The first rule that applies decides:

0. A live process holds the preview's lifecycle lock: the preview is not classified.
1. The root has no valid metadata or its identity does not match, a discard of it has begun, or its daemon is not running: discard.
2. Its recorded worktree no longer exists: discard.
3. Its branch is the head of a merge request that is pending, approved or executing: keep.
4. It was last used under 2 hours ago: keep.
5. Otherwise: discard.

The state of the branch's work unit is not considered. A worktree exists while its `.git` entry does. A request counts when its checkout belongs to the preview's repository, or can no longer be identified.

A use is a pointer, key or navigation event in a visible preview tab, a request that does not come from a browser tab (such as the CLI with the preview's `instanceEnv`), a launch (including one that reuses the preview), a refresh, `native-preview launch` or `seed-briefing-demo`. An open tab's own requests and `/api/health` are not. The time of the last use is the modification time of `last-interaction` in the root. A preview with no such file takes the time its last refresh or launch completed. If the time cannot be read for any other reason, the preview is left as it is and reported as `cleanup-pending`.

Some use is not seen:

- Input inside a sandboxed HTML frame, and events made by page scripts.
- A use that arrives between a discard's last check and its recorded intent. It is treated as one that arrived just after the discard began: the preview is discarded and has to be launched again.

The function is applied in three places:

- **The daemon's storage pass** applies it to every entry of the previews cache. [Candidate acceptance](candidate-acceptance.md) describes when a pass runs. Only a daemon whose ledger may judge the cache includes previews in its passes. Candidate acceptance runs a candidate's code before approval on the live home, ledger and cache, so its storage slice leaves them out. Every 60 seconds the daemon also looks for ready previews whose worktree has gone, and requests a pass when it finds one that was there at the last check. The end of the 2 hours, a stopped daemon and an interrupted launch have no event, so the hourly pass finds them.
- **Automatic branch removal** after a merge applies it to the branch's preview. When the preview is kept, so is the branch, with the reason `preview_in_use`. [Merged-branch removal](features/request-queue.mdx#merged-branch-removal) describes the retry.
- **A launch** applies it to the existing preview of its branch. A preview that would be discarded is replaced, not reused.

`previewLedgerRefusal` in `scripts/preview-custody.mjs` decides whether a ledger may judge the previews in a cache. The default cache, `~/.cache/mandible/previews`, may only be judged with the home `~/.mandible` and its own `mandible.db`. Any ledger may judge a cache elsewhere. Paths are compared after links are resolved. When a ledger may not judge the cache:

- A daemon logs `preview_retention_disabled` once. Its passes leave previews out, and it does not look for missing worktrees.
- Automatic branch removal keeps both the branch and its preview, running or not. It records `trash_refused`.
- A launch is refused before it creates anything, by the rule below.

Removing a branch by name, `iab-preview -- discard` and a refresh use no ledger, so this does not apply to them. An installation whose home is moved with `MANDIBLE_HOME` does not clean up its previews in the default cache, and cannot launch one there; explicit discard still works. When a daemon falls back to the old ledger, `~/.cache/mandible/mandible.db`, because the one in its home is invalid, it also stops cleaning up previews in the default cache.

One cache belongs to one home. `previewHomeRefusal` in `scripts/preview-custody.mjs` allows the default cache only with the default home `~/.mandible`, and any other cache only with a home other than `~/.mandible`, with paths compared after links are resolved. A launch of any other pair is refused before it creates anything, also with `--force-new` or `--dry-run`, and both preview storage classes refuse to be constructed for one. So a pass over one cache never removes a registration, binding or authority that a preview of another cache keeps in the same home.

Removing a branch by name discards its preview whether or not it is in use. If the discard reports `busy`, `interrupted` or `cleanup-pending`, the removal is refused with that reason and can be repeated. A root that records no branch, or records another branch or repository, does not hold the branch.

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

Refresh requires the revision that `status` returns, and that every native consumer has stopped. It builds first, so a failed build leaves the running preview as it was, then replaces the daemon and keeps the preview's data. A launch, or a refresh that has begun replacing the daemon, discards the preview if it fails. A launch that cannot begin to discard the entry it would replace leaves that entry as it was. A launch that finds a preview the retention function would discard, such as an interrupted one, discards it and starts a new one.

## Discard

Discard removes:

- the preview's native children;
- its daemon process;
- its registration, binding and gateway route, and the certificate and key the gateway stored for its host;
- its directory under `preview-authorities` in the Mandible home;
- its local-API socket and outbox;
- its whole root, whether or not a file was declared;
- its lock files.

It leaves the worktree. All of it follows from the root's name: the instance ID is `previewInstanceId(<cache>/<name>)`, and the socket, outbox, binding and certificate host follow from it. Metadata that records another instance ID, or a `previewRoot` other than the root, does not identify the root, which is then debris; so is a launch record whose `runScript` is not `<root>/run.sh` or whose `runtime` or `worktree` is not an absolute path. Debris has no daemon to signal. The command refuses a path that is not a direct entry of the preview cache, and a root whose metadata does not name the given run and the root's own file identity. Links are removed, never followed. A daemon is signalled only while its start time, command and working directory match the recorded launch. A recorded PID that another process has reused counts as stopped. The start time is recorded in UTC. Earlier launches recorded it as text in their own locale and time zone, and English text still matches. When a process has the recorded PID but the recorded start cannot be read, the preview is `unknown`, whatever its phase: a discard, launch (also with `--force-new`) or refresh refuses it, the storage pass reports it as `cleanup-pending`, and nothing changes.

A discard holds the gateway lock while it records its intent in `metadata.json`, removes the registration, reloads the gateway and removes the host's certificate directory. The gateway's own authority under `pki/` and other hosts' certificates are not touched. It then removes the native children, stops the daemon, and removes the files outside the root and the root itself, with `metadata.json` last. The route goes before the daemon stops, so nothing else can receive its traffic by taking its port. Nothing changes before the gateway lock is held, and the retention function is asked again then, so a use or request that came during the wait counts.

A discard that stops after it has begun is `interrupted`, with the step it stopped at. The recorded intent means that the preview no longer counts as running, so the next pass discards it again even if its daemon still runs. The certificate directory is removed on every discard, including a repeated one. A failed gateway reload leaves a pending binding, which the repeat completes. A process that holds an unidentified root open keeps it, as `cleanup-pending`. Discarding a root that no longer exists reports `absent`, and a later run at the same path is never selected. No production daemon restart is needed.

`scripts/preview-discard.mjs` holds the inspection and the removal. `withPreview(root, operation)` takes the root's lifecycle lock and passes the operation the preview's state (`absent`, `debris`, `stopped`, `running` or `unknown`) and its `discard()`. There is no other way to discard.

## State outside the cache

A preview keeps state outside its root: its directory under `preview-authorities`, its socket and outbox in `~/.cache/mandible/local-api`, its registration and gateway block, its binding under `config/local-sessions/preview-bindings`, and the gateway's certificate directory for its host. A root that went without a discard leaves all of it, so the storage pass reconciles it with the previews that exist, wherever it reconciles previews at all:

- **By name.** The previews class lists the names in `preview-authorities` as well as those in the cache. A name with no root has its authority removed under its lock, reported as `remove`.
- **By instance ID.** The `preview-residue` class then removes every registration, binding, certificate directory, socket and outbox whose instance ID is not that of a name in the cache with a root or lock file. A launch holds a lock file from before it creates anything, so a launch in progress counts as existing. The class reads those names holding the cache's lock-namespace guard, which every preview operation takes before its own lock. Its `registrations` entry takes the gateway lock, reads the names under the guard and releases the guard, then removes registrations, bindings and certificates with one gateway reload for all of them. A launch that held a lock file when the names were read is among them, and one that starts later cannot register before the gateway lock is free. Its `local-api` entry removes sockets and outboxes holding the guard from reading the names to the end. The local-API directory belongs to the user's home, so only a pass over the default cache has a `local-api` entry. No lock is waited for: a held one makes its entry `busy`.

Only preview state is a candidate: a registration with role `preview` and a `preview-` instance ID, a binding, socket or outbox named for such an ID, and a certificate directory of the host `previewHost` gives one. The `main` registration, the production socket and outbox, `app.mandible.localhost` and the gateway's authority under `pki/` never are. A socket that something listens on is kept with its outbox. A route-cost sweep daemon keeps its socket and outbox in its own run root, which the scratch class removes with it. Private keys are removed with their directory and never read.

## Locking

Launch, refresh, status and discard hold the root's lifecycle lock from start to finish. None of them waits for another holder: a held lock rejects with code `PROCESS_LOCK_BUSY`, which means an operation is in progress, and the message names the lock. The lock is a kernel lock, so it is free once its holder dies. Its files are removed on release when the root does not exist. One permanent `.lock-namespace` pair in each directory guards that removal. Taking a lock waits up to 10 seconds for the guard; the removal does not wait, and a held guard leaves the files to the next operation on the name, which a pass also performs. The lock order is parent preview, native child, installation gateway.

The daemon's pass does not wait for the gateway lock. A launch, a refresh, `iab-preview -- discard` and branch removal wait for it up to 60 seconds. A discard that cannot take it reports it by name and has changed nothing. Branch removal runs the discard in its own process, with a limit of 180 seconds.

Registration updates compare the complete installed tuple and the run's binding. One installation lock covers the mutation, reading the full registry, and rendering and applying the gateway configuration through `local-runtime`. Unrelated rows remain intact.

## Logs

Preview stdout and stderr use their own instance paths and the daemon's configured rotation bounds: 16 MiB and five segments by default. Persisted operational-log retention remains seven days by default and honors explicit settings. Shutdown waits for in-flight retention before closing its database. Startup never performs blocking `VACUUM`.
