# Package/runtime acceptance

The approval view labels the existing candidate gate **Package/runtime
acceptance**. It checks exact package bytes and runtime behavior in an isolated
instance; a pass does not establish that an installed upgrade will converge.
The CLI command is `candidate-acceptance`; stored/API fields use
`candidate_acceptance`.

Run the bundled daemon and packaged desktop from one clean, committed candidate:

```sh
runtime=$(scripts/bun-runtime.sh)
PATH="$(dirname "$runtime"):$PATH" "$runtime" run candidate-acceptance -- \
  --project <canonical-project-id> --work-unit <canonical-delivery-work-unit-id>
```

The project and delivery work unit come from the live Mandible registry. The coordinator supplies its integration work unit for the final gate. No preview, installed application, LaunchAgent, or production database is restarted or replaced.

The bundle transaction assesses the exact signed complete shipped application
and its isolated bundled-runtime behavior. Full-corpus source-preview route
performance is a separate standalone `route-cost-sweep` diagnostic, tracked by
[issue:2a96e3d]. A bundle pass does not claim that corpus-performance assessment
passed. Its first/warm 100 ms contract remains unchanged; bundled-runtime live
health retains its 250 ms stall, lag, and memory checks.

The command builds the finalized application through the installed-release assembler, verifies its signature, resource inventory and candidate provenance, then starts the application's shipped Bun/daemon and Caddy directly. It does not register or upgrade SMAppService jobs. Daemon, gateway and GUI run with the checkout, dotfiles, Homebrew and developer runtime stores denied, and the application read-only. It verifies the exact instance, generation, startup commit and epoch. It creates an operator fixture through that daemon's private socket. The packaged webview uses an isolated, nonpersistent browser store, opens Settings, changes the app theme, and checks the persisted preference revision. The window remains open until a fresh observation from the same production collectors covers the actual end of the interaction, after one collector turn accounts for just-completed blocking work. The ordinary 30-second reporting sampler is unchanged; acceptance does not wait for that reporting tick. Daemon and native logs are assessed after owned processes stop, including shutdown.

The packaged app runs unattended: in acceptance mode its window is never shown, never takes focus, and the app has no Dock icon or menu bar (macOS activation policy `Prohibited`, set before launch). The webview still loads and drives the dashboard.

Candidate acceptance and the built-in post-merge rebuild apply to runtime self-update requests whose server-captured change report touches the production source paths declared in `scripts/build-revision.mjs`. These include the daemon, UI and its assets, native app, CLI, build and acceptance scripts, configuration, and dependency/runtime pins. Both old and new paths count for renames and deletions. Changes outside those paths, such as `README.md` and `docs/` screenshots, skip acceptance and the built-in rebuild, without opening a rebuild window or scheduling a restart. A request without a change report bound to its reviewed head remains gated. Other configured hooks still run, and existing durable hook plans retain their reviewed commands and execution history.

A held runtime handoff lock defers acceptance scheduling until the installation
is available. A lock appearing during a valid isolated run does not invalidate
its result. Acceptance does not inspect production service definitions: owned
drift neither fails a run nor invalidates a passing result.

Before approval and when queued execution takes its turn, publication checks
service ownership for requests that rebuild the runtime. Foreign jobs or files
and unreadable ownership evidence refuse publication with the affected service
and concrete reason. Entirely absent services are ready. Owned drift is
reconciled by the ordinary handoff. The request detail, queue and history expose
ownership refusals and the retained handoff-lock blocker, without repair
commands. Documentation-only exemptions remain unchanged.

Approval of a request within that scope requires a passing result for its exact retained candidate. The main daemon starts a run when such a request is submitted or superseded, whenever its candidate is re-pinned onto a moved base, and at startup for pending requests without a result for their current candidate. A failed result requires an explicit retry, including after restart. After a merge moves the base, the merge's finalizer re-pins every pending request's candidate. While a runtime handoff holds its lock the finalizer cannot, so the daemon's 30-second idle tick re-pins every stale candidate once no lock is held, as does startup. The tick never repeats a failed result. Approval and `mandible auth acceptance run` also re-pin a stale candidate first. Runs execute one at a time; each checks out the request's pin commit in the daemon's detached acceptance checkout, runs a frozen install, and runs this command there. Before the checkout and again when the run ends, the run renames the checkout's build outputs into `<git-common-dir>/mandible-removing/`, outside the checkout; the background deletion described in [Trash custody](trash-custody.md) removes them, and its speed or failure never affects the result. The checkout must be on the same volume as the Git directory; otherwise the run fails as an environment fault before checkout. The record binds the candidate tree, reviewed base and reviewed head, so a moved base or head makes it stale.

A record is written when a run starts, as `running`, and ends `passed` or `failed` with a reason. A newer candidate or a resolution of the request aborts the open run and fails it with the reason. A run a daemon restart interrupted is failed at the next start and runs again. The request view shows the state (`none`, `running`, `passed`, `failed` or `stale`) with any reason. `mandible auth acceptance show <request>` reports it with the local time the current run started, and `mandible auth acceptance run <request>` reruns a failed or stale result after a cause outside the candidate is fixed.

A failure reason is written for the approver, in product terms: it says what was checked, with the values compared where there are any, and ends by saying whether the failure points at the branch (fix it), at the acceptance environment (rerun), or could be either (rerun once; a repeat points at the branch). `scripts/acceptance-failure.mjs` owns that wording. A check that knows its cause throws an `AcceptanceFailure` with its fault and compared values. Any other error is described by the stage that was running when it happened. The result's `failure` field keeps the fault, the raw detail and the compared values.

A passing result is a pre-merge package/runtime assessment. It does not attest
the SMAppService upgrade transition, installation adoption, delivery convergence,
native Connections setup, secure gateway trust, or every product workflow.
Exact unmodified package bytes are checked here and again during the actual
post-approval handoff. Upgrade lifecycle qualification uses the separate
[native private fixture](runtime-handoff.md#verification); it does not prove
identical unmodified product package bytes. Retain its source-bound evidence
before creating the request and reference it in the initial review message.
See [upgrade qualification](accepted-package-delivery.md#qualification) for the
command and evidence boundary.

The isolated runner verifies the app's signature and full resource inventory.
It records the package digest and checks the bundle root and manifest against
that verification receipt before executing the daemon. It then runs a second
copy of the daemon entrypoint in preflight mode against the isolated running
daemon's ledger. Preflight loads the shipped runtime, opens the ledger read-only
and reports the schema version. No migration or service registration is part of
this check.

Each run records its exact project, work-unit owner, instance and generated outputs before producing them. The shared owned-run lifecycle saves a compact receipt outside the scratch root and reclaims disposed raw material after assessment or failure. Unknown files, active consumers, identity drift and cleanup errors preserve the remaining bytes and fail the gate. The receipt contains source and executable hashes, the runtime, interaction evidence, log digest, shutdown results and cleanup outcome. Apparent unlinked bytes are reported separately from physical space recovery.

When a daemon-managed acceptance settles, it reads the bounded failure details for the ledger before deleting the scratch root and its cache checkpoints. If an interrupted run still owns an unsealed package, the compact scratch disposition stays until that package is cleared. An accepted package's certificate belongs to durable release storage.

The daemon reconciles generated storage in passes. A pass runs at daemon startup, when an approval request is resolved, updated or changes lifecycle, and once an hour, which covers what no event announces. A pass that leaves something unsettled can also cause a retry, as described below. One pass runs at a time; requests made during it coalesce into one more. Acceptance and the route sweep also reconcile before they allocate, for as long as their own time limits allow.

A pass is complete when it has reconciled every entry of every storage class: acceptance and route-sweep scratch, then handoff debris, then accepted releases. It runs in slices, each in its own process. A slice takes no new entry after 5 seconds; it returns a `cursor`, and the daemon runs the next slice from it at once. The cursor names the last entry reconciled, so entries added or removed meanwhile never hide another. An entry that has gone by the time it is reconciled is settled.

The slice process reports each entry as it starts and as it ends. A slice is stopped after 120 seconds, a limit that is there only for a hung process. When a slice is stopped or fails partway through an entry, the pass keeps the rows already reported, records that entry as `interrupted`, and continues after it. A slice that fails with no entry in progress fails the pass. Stopping the daemon stops the slice, even during a disposal, and the pass at the next startup completes the disposal. The daemon logs each pass as `generated_storage_pass` with its outcome, slices, interrupted entries, unsettled records and duration.

Three actions mean that an entry is not settled: `busy`, a process holds a lock it needs; `interrupted`; and `cleanup-pending`, a disposal reported its own failure. The daemon records when each was first seen in `generated-storage-unsettled.json` in the cache, so a restart does not reset the time. It forgets a record once a pass no longer finds it. `interrupted` and `cleanup-pending` have one record per entry. `busy` has one record per hold of a lock, from when the lock is taken until it is released, however many entries wait on it. A `busy` row's `hold` names the lock, the PID of its holder, and an ID that is new each time the lock is taken, so a later hold is a new record even if the same process takes the lock again. While any record is less than 15 minutes old, a pass runs 60 seconds after the last one. After that, only hourly and event passes retry it.

The ID is in the lock's owner record and in the command of the `lockf` process that holds the kernel lock. A refused attempt reports a hold only if the owner record it read beforehand names a `lockf` process that still runs with that ID afterwards: the kernel lock lasts exactly as long as that process, so the attempt met that hold. It looks for up to 500 ms, because a new holder writes its record just after it takes the lock. A lock whose owner record is missing, unreadable or left by an earlier holder has no known holder to wait for, so an entry that meets one is `cleanup-pending`.

Process lifetime and recorded process groups establish whether interrupted scratch is abandoned; open-file inspection additionally checks consumers. Cleanup saves its outcome outside the generated root, removes only declared outputs, preserves unknown entries, and retries partial deletion without repeating acceptance, publication, merge, or handoff.

Accepted packages are disposed by default. An exact package is retained while it is installed or selected by a request that can still execute or retry delivery. A failed, expired, or needs-rebase request keeps its selection while the request can be retried with that candidate. A completed request keeps its selected package while a pre-admission rebuild can still use it. Archived handoff retirement ends retry for the recorded execution. Active producers, handoff operations and filesystem consumers delay cleanup until their custody is released.

Retention is reachability from roots. The roots are the installed release, each unsettled handoff journal (which holds only the releases it names), and the ledger's live selections. Admission writes nothing into its handoff directory before `journal.json`, and it does that work under the installation gateway lock that disposal also takes. The ledger holds the selected release until the publication intent that `freezeRuntimeHandoffPublication` records; from that intent to the first journal write, only the gateway lock that the admission holds protects it. A handoff directory named `<request>-<execution>` without a journal is therefore debris: it holds nothing, and `--apply` removes it under the gateway lock (`handoffs` rows, `swept`). While another process holds that lock, the row is `busy` and a later pass removes it. An entry no crash of Mandible can produce is a defect: an unparseable journal or one without schema, binding or phase, a non-string release reference, a symlink entry, a non-canonical handoff root, or unreadable installed or active-handoff ownership. A defect cannot name its release, so it holds every release. It is listed under `defects`. A plain file beside the handoff directories, such as a Finder `.DS_Store`, or a journal-less directory with any other name, is not a handoff and is ignored.

The `generated-storage-cleanup` operational incident reflects the last pass. It is raised when the pass failed, a defect exists, an entry has been `interrupted` or `cleanup-pending` for 15 minutes, one hold of a lock has been `busy` for 60 minutes, a handoff journal that is fenced or is not the active owner still holds a release more than 24 hours after its fence (or, unfenced, its admission deadline) (`roots`), or more than 16 accepted payload directories are present (`payloads`). The next pass without a finding resolves it.

Acquisition and disposal claims share a short SQLite write boundary. Inspection, application hashing and unlink run outside it. Immutable acceptance evidence and release receipts survive payload disposal. The reusable acceptance checkout and unique writable previews are outside collection.

Inspect or apply the same retention decision with:

```bash
bun scripts/generated-storage.mjs
bun scripts/generated-storage.mjs --apply
```

Each command runs one slice and prints JSON lines: a `start` and an `end` event for each entry, named by its `storage` class and `key`, with the entry's `rows` in its `end` event, and then one `slice` event. If that event's `cursor` is not null, pass it as `--cursor '<json>'` to run the next slice. Optional `--home`, `--db` and `--cache` select an isolated installation. Inventory opens the ledger read-only and changes no files. `disposed` reports intentional payload removal with its durable cleanup outcome. `cleanup-pending` retains the reason and is retried by maintenance.

Inspect one exact restored run UUID with the recovery command. It verifies the sealed application and either a recorded discard or the ledger's exact supersession of an unpublished selection. It checks current installation, handoff, ledger and consumer holds. This works even when historical acceptance proof was in deleted scratch storage. Pending requests with missing legacy evidence run fresh acceptance for their exact candidate at daemon startup or when acceptance is retried.

```bash
scripts/bun-runtime.sh --exec scripts/recover-restored-accepted-release.mjs <run-uuid>
scripts/bun-runtime.sh --exec scripts/recover-restored-accepted-release.mjs <run-uuid> --apply <dry-run-token>
```

Take a fresh, consistent online ledger backup before applying recovery to a live installation. Apply rechecks the reviewed evidence and current holds, then renames the restored directory into `accepted-releases/.restored-quarantine/<run-uuid>` on the same volume. The adjacent recovery receipt records the exact move and supports retry after interruption. Keep it with the quarantined directory for reversal. The accepted-release seal and compact outcome remain in `.receipts`, and moving the directory does not reclaim its storage. Admission and installation still require the original acceptance evidence.

Purge a reviewed quarantined release with a separate dry run and token. Purge records the verified inventory before unlinking and can resume with the same token after interruption. Both historical receipts remain available.

```bash
scripts/bun-runtime.sh --exec scripts/recover-restored-accepted-release.mjs <run-uuid> --purge
scripts/bun-runtime.sh --exec scripts/recover-restored-accepted-release.mjs <run-uuid> --purge --apply <purge-token>
```

Retain diagnostic scratch for investigation with `--apply --retain <metadata.json> --reason
<need> --review-by <ISO-date>`; release it with `--apply --release <metadata.json>
--reason <resolution>`. A review deadline never grants deletion authority.
Accepted package retention follows installation and request custody.
Route sweeps using `--keep` additionally require `--project` and `--work-unit`
owner IDs, `--reason`, and `--review-by` within seven days. Ordinary disposable
sweeps use process ownership without inventing ledger work units.

Before execution, a run copies the built application into pending owned-run custody and checks its signature and whole-app digest. After the runtime checks and scratch cleanup pass, it checks that the exercised app is unchanged and seals it in place. Only a passing acceptance row authorizes selection of its receipt. A sealing or cleanup failure fails the row; any preserved material remains owned by its delivery work unit.

The daemon explicitly advertises `MANDIBLE_ACCEPTANCE_RECEIPT_SCHEMA=mandible-accepted-release@2`. V2 stores the app at `<authority-home>/accepted-releases/.v2/<run-id>/Mandible.app` and seals a single UTF-8 certificate at `<authority-home>/accepted-releases/.v2/.receipts/<run-id>-accepted-release.json`. The certificate is capped at 64 KiB and records:

- The exact candidate pin, tree, base and head; run, acceptance row and request; canonical project and work unit.
- The owned app locator, whole-app SHA-256, exact installed-manifest SHA-256 and target.
- The acceptance contract version, fixed gate verdicts, and bounded interaction, health and shutdown observations.

The certificate contains no shipped inventory or raw diagnostics. Operations that need the manifest read it from the retained or installed app and verify it against the certificate. Diagnostic output and ledger summaries are size-bounded projections and do not confer acceptance.

For bootstrap, an old daemon sends no capability. The producer then uses the existing `mandible-accepted-release@1` format, including its embedded shipped manifest, with the app and receipt at their original locations and a hash-verified, bounded proof stored at `<authority-home>/accepted-releases/.receipts/evidence/<run-id>-acceptance.json`. Unknown capabilities are refused. Both receipt versions remain readable; historical v1 receipts retain their original evidence path, digest, and bytes.

The result's existing string `receipt` field carries
`accepted-release:<receipt-sha256>:<base64url-absolute-receipt-path>` (at most
512 characters). It survives the legacy authority's 64 KiB result compaction.
`resolveAcceptedRelease(reference, expectedCandidate)` verifies the exact receipt, evidence, custody identity, whole app, and installed manifest. It returns `{receipt, app, resources, release}` or refuses. It never selects a newer run or rebuilds bytes.

The daemon binds a passing acceptance automatically as one `checkpoint_add`
action with `kind: accepted-release`, targeted at the request-bound delivery
work unit's canonical issue. The verdict, selection, and system `revised`
lifecycle event commit atomically before readiness is broadcast. The selection
is covered by the ordinary approval signature. Approval checks the exact
candidate, receipt and evidence without hashing the app in the daemon; frozen
execution verifies and installs the selected bytes without rebuilding.
Retries replace an untouched system-derived selection in place. A veto, manual
edit, or deletion is preserved and requires explicit reconciliation. Stale
request, candidate, lifecycle, or custody changes fail finalization.

For the first upgrade from a legacy authority only, a prearmed custodian uses
`scripts/stage-accepted-release.mjs` after acceptance passes, with the normal
credential, lifecycle revision and custody-generation checks. That old daemon
cannot bind atomically, and supplies null acceptance row/request IDs to the
harness. The helper binds its exact external row and `result.receipt` before
approval. Once upgraded, subsequent deliveries use automatic binding.

Retention is one app per passing acceptance, owned by the delivery work unit.
These directories are durable release material, not cache entries. Generic
owned-run cleanup refuses their unresolved interactive outputs. After delivery
or abandonment the owner calls `disposeAcceptedRelease(reference, candidate,
reason)`, which explicitly finalizes the retained run with a discard disposition
and uses ordinary owned-run cleanup. Pending approval never
expires retained bytes. The immutable accepted-release receipt and compact cleanup records stay outside the package cleanup root, so receipt references and digests survive disposal.

Release operations acquire a permanent namespace guard before opening a run lock. Negotiated v2 runs use the hidden `accepted-releases/.v2` namespace, a versioned owner record, and lock filenames outside the legacy lifecycle convention. Once the root is absent and its compact outcome records completed cleanup, later operations cannot open a new per-run lock. Retirement checks those facts under the namespace guard, takes the existing child lock exclusively, and removes the verified lock and owner files. Maintenance retries interrupted retirement. Legacy pairs remain until a cutover can drain older installed runtimes, retained helpers, and source scripts and fence their future invocations against the authority home.

The command reports missing platform or candidate prerequisites as `unavailable`, and execution, interaction, log or cleanup failures as `failed`; the daemon records either as a failed run with the reason. Only `passed` exits successfully. An incomplete health observation never passes
this finite gate. Event-loop stalls, lag warnings, memory warnings, concrete
errors and non-HTTP event storms retain their acceptance policy. Aggregate HTTP
method/route volume is diagnostic: bounded counts, peaks and statuses remain in
the evidence without treating independent healthy clients as a feedback loop. A failed assessment never authorizes rerunning a protected merge.

## Bounded verification

Final verification budgets are source checks at most 10 seconds, the separate
native fixture at most 20 seconds, and automatic package/runtime acceptance at
most 60 seconds including a 5-second cleanup and receipt reserve. Their aggregate
budget is at most 90 seconds, with a roughly 60-second target. These are limits,
not measured timings or a claim that qualification has run.

The executor establishes one absolute 60-second deadline before checkout,
runtime resolution, and frozen dependency preparation. It passes that deadline
to the candidate's own script. Retained-package binding and acceptance-row
finalization after the script share that deadline; a binding overrun rolls back
the passing verdict and selection. Every nested command consumes the remaining
budget; the script stops active work before the cleanup reserve. A legacy
installed executor cannot retroactively bound preparation before it starts the
candidate script or binding after it exits: that first result explicitly
identifies its cap as candidate-script scope. Report the actual acceptance row's start-to-finish time
separately from the script elapsed time. A deadline, stale health reading,
incomplete required data, failed request, or incomplete cleanup fails the gate.

Sealing the exercised package and finalizing and reclaiming its scratch run
execute in a supervised subprocess of the same candidate script, using the
existing owned-run and accepted-release helpers. The original deadline includes
the earlier package copy, hashing, consumer inspection, descendants, and receipt
writing. A bounded evidence file is retained before that work starts; interruption leaves
owned material for inspection and fails acceptance. Nested supervisors allow
the inner TERM/KILL/join to finish before an outer process can be killed.

Acceptance builds and signs the application once through `tauri:build` and the
installed-release assembler. It verifies complete shipped inventory and source
provenance, then starts the isolated bundled runtime with checkout resources
denied. After exact instance/generation readiness, it exercises actual packaged
Settings persistence while observing the same production health collectors.
The source-preview route-performance benchmark is outside this transaction.
No incomplete benchmark is relabeled as passed, and standalone sweeps retain
all existing request, completeness, first/warm, and deadline behavior.

Starting at readiness, the observer reads current
production event-loop and memory diagnostics without resetting the collectors,
advancing completed sequence numbers, changing warning state, or logging on
GET. The health response also retains the last completed periodic window.
Checks enforce continuous coverage across a periodic reset, stable startup
epoch and exact generation, lag/stall classification, and current memory
thresholds. Settings completion wakes the abortable poll; one fresh request
begun after that actual completion lets the existing collector run for a turn before the final
read. The owned Settings report supplies its actual completion timestamp, and window
liveness and epoch remain checked through final coverage. The original active deadline still applies.

This proves contemporaneous workload responsiveness and current memory. A run
finishing before the first reporting tick does not exercise that periodic
callback; results record how many periodic windows actually completed during
observation. The collector contract regression separately checks that live
reads preserve completed evidence, periodic reset, and warning behavior.
Phase results, bounded stderr, cleanup outcome and the durable owned-run receipt remain
available on failure. The finished application that ran supplies exact package
evidence and retained release custody.

The diagnostic result retains startup phases from the owned daemon and desktop processes. Their wall timestamps and startup epoch correlate daemon readiness with the native shell's first renderer frame. Each process also reports its own monotonic elapsed time. The packaged acceptance window stays hidden, so its first frame is an isolated rendering measurement. Installed outage and visible window timing come from an installed handoff and its client traces.

## Diagnostic replay

For an authorized investigation, the same packaged execution pipeline can reuse
an existing finalized app from a failed run:

```sh
bun scripts/candidate-acceptance.mjs --project <project> --work-unit <unit> \
  --diagnostic-receipt <failed-owned-run-receipt.json> --diagnostic-app <Mandible.app>
```

This verifies the failed run's package digest, candidate and shipped inventory,
then skips all builds. The unchanged GUI/setup/health checks
run with Bun CPU profiling and the private-socket stall probe/native sampler.
The same total 60-second deadline and cleanup reserve apply to the diagnostic runtime. Output always has schema
`mandible-candidate-diagnostic@1`, status `diagnostic`, and `qualifying: false`;
it exits nonzero and cannot supply passing candidate acceptance or an accepted
release. `observation_status` records the underlying check verdict.

Profiles, probe records and full fixture logs transfer to an evidence owned run
under `acceptance/diagnostics/<run-id>` before scratch is reclaimed. The owning
work unit retains this interactive evidence until it is registered as an
artifact or explicitly discarded with ordinary owned-run finalization/cleanup.
The original failed acceptance row and receipt remain unchanged.

Co-Authored-By: Codex (GPT-5) <codex@openai.com>
Co-Authored-By: Codex (GPT) <codex@openai.com>
