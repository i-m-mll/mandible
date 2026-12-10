# Daemon stall profiling

The daemon runs on one event loop, so any synchronous turn delays every client. Candidate acceptance fails, and a self-update handoff records a performance finding, when a diagnostic window's `eventLoop.maxMs` reaches 250 ms (`EVENT_LOOP_STALL_BUDGET_MS`, `src/runtime-health-contract.ts`).

The daemon's [stall records](#stall-records) name the work that held the loop. The tools below say when each stall happens and which JS functions caused it, for the time the records leave unattributed.

| tool | answers |
|---|---|
| `scripts/daemon-stall-probe.mjs` | when each stall starts and how long it lasts, on any daemon, read-only |
| `scripts/replay-request-mix.mjs` | loads a preview with a logged production request mix |
| `scripts/daemon-load.ts` | whether a checkout stalls under a replayed agent swarm, and which holders exceed the budget |
| `scripts/cpuprofile-windows.mjs` | which JS functions were on the CPU during each stall |

macOS `sample` shows Bun's JS frames as unsymbolized `???` addresses, so it can only separate a stall by its native leaf: a synchronous child process (`kevent64` under a JS frame), SQLite, or pure CPU. Function names come from Bun's own sampling profiler (`--cpu-prof`), which needs a daemon started with the flag.

A preview runs the same route code, so it reproduces stalls caused by route or timer work. It cannot reproduce a stall that comes from main-instance work or from the live ledger's cache state:

- A preview's effects can't exceed its role's ceiling. Shared maintenance (request startup recovery, the startup work scan, ingestion) runs only on the main instance.
- A preview's ledger copy was just written, so it is fully in the OS file cache. The route-cost sweep's `--evict` mode reproduces cold ledger reads on that copy.

Measure main-instance work on production. `bun scripts/local-runtime.mjs restart` restarts the backend and confirms a new startup epoch. Unchanged gateway definitions stay loaded and the app reconnects; changed gateway definitions are reloaded too. The service executable and PATH come from the installation, so invoking this command under a different Bun or shell does not alter their definition. To profile one production process:

```sh
launchctl setenv BUN_OPTIONS "--cpu-prof --cpu-prof-dir=$PROF"
bun scripts/local-runtime.mjs restart &   # unset as soon as the new pid appears:
launchctl unsetenv BUN_OPTIONS
# measure, then stop that pid yourself so launchd's 20 s exit timeout
# cannot SIGKILL it before the profile is written; KeepAlive relaunches it clean
kill -TERM <pid>
```

If a merged request's convergence hook failed, `mandible request retry-convergence <request>` executes that hook again without merging again. `mandible request handoff recover <request>` only verifies an already-live exact generation; it does not run a build or restart. Resolve service-definition drift through the lifecycle command before retrying. A held handoff lock must be resolved through its owning handoff first.

Record host load as timing context. The 1-minute load average includes past activity and does not establish current contention. Judge the actual handler turns, event-loop stalls and required readings.

## Stall records

The daemon names the work that held its loop (`src/main-thread-work.ts`). Every source of main-thread work is labelled where it is dispatched: an HTTP request by its route's operation id, a timer as `timer:<name>`, a worker message as `<worker>:<kind>`, an SSE publish as `sse:<event>`. A label is charged for the synchronous run of its dispatch and for every SQLite call (`src/sqlite.ts`) and synchronous child wait (`src/sync-child.ts`) it causes later, including those in its async continuations. JavaScript an async continuation runs between those calls is not measured.

A 20 ms drift timer divides time into turns. A turn whose delay reaches the stall budget keeps its charges, and each 30 s window's `daemon_event_loop_stall` line carries:

- `stalled_ms`: the delay of the window's stalled turns;
- `holders`: the top labels across them, each with `on_loop_ms`, `sql_ms` (SQLite execution), `lock_wait_ms` (SQLite waiting for a database lock), `child_wait_ms` (synchronous child processes) and `slowest_sql`, a prefix of its slowest statement;
- `sql_ms`, `lock_wait_ms` and `child_wait_ms`: the same split over all stalled turns;
- `wall_ms` and `cpu_ms`: the stalled turns' wall time and the main thread's CPU time in them (`process.threadCpuUsage`). CPU near wall time means the thread was computing; far below it, it was waiting: on I/O, a page fault, a lock, or the scheduler. `major_page_faults` and `involuntary_context_switches` over the same turns (process-wide, from `process.resourceUsage`) say which;
- `unattributed_ms`: stalled time no label accounts for. SQL run outside any label appears as the holder `unlabelled` and counts here;
- `stalls`: the eight longest stalled turns, each with its own holders and unattributed time, SQL split and usage figures.

Lock waits are measurable because `src/sqlite.ts` waits for a lock itself at the start of an autocommit statement, which has made no change when it fails with `SQLITE_BUSY`, for up to the connection's busy timeout (`PRAGMA busy_timeout` reads and sets that value). Inside a transaction, in a script of several statements, and in a blocking `wal_checkpoint`, SQLite's own busy handler waits instead, because a retry could repeat work or a checkpoint would report "busy" rather than fail; those waits count as execution.

The `daemon-event-loop-stall` incident records the raising window's holders, `stalled_ms`, `unattributed_ms`, `sql_ms`, `lock_wait_ms`, `child_wait_ms`, `stalled_wall_ms`, `stalled_cpu_ms`, `major_page_faults` and `involuntary_context_switches`. Each `http_request` line carries the request's `on_loop_ms` beside its `duration_ms`, so queueing behind other work is the difference.

## Recover convergence after a repair

After fixing a condition that caused a post-merge hook to fail, run `mandible request retry-convergence <request> [--hook <id>] [--json]` to rerun its snapshotted command without repeating the merge. `complete` confirms convergence; `pending` means the retry was admitted and is still running; `failed` exits nonzero. If the daemon disappears during a self-update, the outcome is unconfirmed. Inspect `mandible request show <request>` once it returns before deciding whether another explicit retry is needed. The CLI never reposts automatically.

`mandible request handoff recover <request>` is verification-only: use it when the exact merged generation is already live. It observes that generation and settles the failed handoff without rerunning a hook, build, installer, restart or merge. A handoff that still needs repair must be repaired before recovery.

## Probe stalls on any daemon

```sh
bun scripts/daemon-stall-probe.mjs --duration 600 --json > probe.jsonl
```

The probe requests `/api/health` over the daemon's Unix socket every 20 ms. Health is answered in about a millisecond, so a request slower than `--threshold-ms` (default 150) was queued behind a blocked loop, and its start time is the stall's phase.

On exit it prints to stderr the phases at which stalls recur every 30 s and every 60 s. For each 2 s phase window it takes the worst stall in every complete period and ranks phases by the median, so a timer that blocks in every period stands out from load that blocks at random phases. Run at least three periods (`--duration 300` gives nine 30 s periods). A timer's phase is fixed when the daemon starts, so it moves on every restart. Example from production on 2026-10-24, with a 30 s job stalling about 1 s at :19/:49 (excerpt):

```
9375 requests in 300 s; 157 over 150 ms; worst 1138 ms
recurring stalls (UTC second of the minute):
  every 30 s at :19/:49 (+1 s)  median 1002 ms over 9 periods (943, 1002, 1073, 1138, 843, 958, 1081, 1067, 844)
  every 30 s at :00/:30 (+1 s)  median 262 ms over 9 periods (0, 262, 286, 518, 245, 411, 241, 402, 233)
  every 60 s at :56 (+1 s)  median 248 ms over 4 periods (235, 248, 388, 0)
```

- `--socket <path>` selects the daemon; the default is `$MANDIBLE_SOCKET`, otherwise the production socket. A preview's socket is `health.local_socket_path` in the launcher's JSON.
- `--timeout-ms` (default 2000) abandons a request after that long and reports it as an error; raise it to measure waits longer than 2 s. With `--json` the last line is a summary: request count and health p50, p99 and maximum.
- `--sample` runs `sample <pid> 1` while a request is still past the threshold, capturing the stall in progress (`--sample-max`, default 20). The pid defaults to the socket's listener, found with `lsof`; production's daemon is the `production-runner.mjs` process.

The probe only reads health, so it is safe against production.

## Symbolized CPU profile of a preview

1. Check resources: at least 8 GiB free (`df -h ~`; a preview copies about 0.9 GB of ledger) and a quiet machine (`uptime`).

2. Start a preview of the worktree under test. The daemon runs from source, so only the UI bundle needs building, not the full typecheck build:

   ```sh bun run build:ui bun run iab-preview -- --no-build --json > preview.json ROOT=$(jq -r .previewRoot preview.json) SOCK=$(jq -r .health.local_socket_path preview.json) PIDFILE=$(jq -r .pidFile preview.json) PROF=$(mktemp -d)   # outside $ROOT, which discard removes ```

   The preview needs one owning delivery work unit. To profile a branch that is checked out elsewhere, such as an integration branch, check its head out as `wt new integration/<name> <branch>` and pass the work unit you are delivering under: `--owner-project mandible --owner-work-unit <id>`.

3. Restart that preview daemon under the profiler. `run.sh` is the preview's own launch script; it passes the environment through, and Bun reads extra flags from `BUN_OPTIONS`:

   ```sh kill -TERM "$(cat "$PIDFILE")" while kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; do sleep 0.2; done BUN_OPTIONS="--cpu-prof --cpu-prof-dir=$PROF" nohup /bin/zsh "$ROOT/run.sh" >/dev/null 2>&1 & until curl -sf --unix-socket "$SOCK" http://localhost/api/health >/dev/null; do sleep 0.5; done ```

   The default 1 ms sampling interval is as fine as JSC delivers in practice (a requested 250 µs measured 1.2–1.3 ms).

4. Drive load and record stalls together:

   ```sh bun scripts/replay-request-mix.mjs --socket "$SOCK" --loop & REPLAY=$! bun scripts/daemon-stall-probe.mjs --socket "$SOCK" --duration 300 --json > probe.jsonl kill -INT $REPLAY; wait $REPLAY ```

   `replay-request-mix.mjs` replays the GETs that production logged (`http_request` lines in `~/.cache/mandible/production-stderr.log`, about 20 minutes per 16 MiB segment; older segments are `.1` … `.5`) at their original relative times, with at most `--concurrency` (default 6) in flight. It skips `/api/health`, which is mostly other probes. `--from`/`--to` select the window and `--loop` repeats it. If the preview is slower than production, requests queue and the replay reports how far it fell behind; the load then exceeds production's. To profile one route, call it directly instead, for example `curl --unix-socket "$SOCK" http://localhost/api/repos/mandible/audit`.

   Keep a profiled run to about five minutes. The profiler keeps every sample in memory until exit: under the production mix a profiled preview's RSS grew about 300 MB a minute (13 GB after 12 minutes of a saturating replay), while the same preview unprofiled held at 225 MB. A profiled preview therefore also trips the daemon's memory warning; that warning is not evidence about the code under test.

5. Stop the daemon. Bun writes the profile when the process exits, which can take 15 s after SIGTERM:

   ```sh P=$(cat "$PIDFILE"); kill -TERM "$P"; while kill -0 "$P" 2>/dev/null; do sleep 0.2; done ls "$PROF"   # CPU.<date>.<time>.<pid>.0.001.cpuprofile ```

6. Attribute the stalls:

   ```sh bun scripts/cpuprofile-windows.mjs "$PROF"/*.cpuprofile --stalls probe.jsonl --min-ms 250 ```

   For each stall it prints the functions on the CPU (inclusive and self, with `file:line`) and the hottest complete stacks. Without `--stalls` it summarizes the whole profile. Samples carry wall-clock timestamps, so `--window <iso>,<ms>` also accepts times read from the daemon's log. The `.cpuprofile` also opens in Chrome DevTools or speedscope. On main at 20579683 the whole profile under the production mix read:

   ``` whole profile: 118952 samples (~152496 ms on CPU) inclusive 95%  113208  (anonymous) src/routes/conversations.ts:873 71%   84577  buildConversationSidebar src/conversations/sidebar-projection.ts:165 69%   82657  resolveCanonicalProject src/conversations/sidebar-projection.ts:72 47%   55505  normalize 26%   31149  sqliteCall src/sqlite.ts:54 ```

7. Discard the preview as soon as the measurement is done:

   ```sh bun run iab-preview -- discard --root "$ROOT" \ --run-id "$(jq -r .ownership.runId "$ROOT/metadata.json")" --json ```

## Replayable load

`scripts/daemon-load.ts` measures whether a checkout's daemon stays responsive under the load of an agent swarm. It takes minutes, so it is a per-round verification, not part of the default suite. It starts the checkout's daemon on a copy of a ledger snapshot and, for `--duration` seconds (default 300), runs three parts at once:

- **Transcript replay.** Each `--transcript` is a Claude session directory (`~/.claude/projects/<key>/<uuid>`). Its transcript and every subagent transcript are appended, line by line, to copies under the run's private `~/.claude/projects`, on the original timeline from `--from` at `--speed` original seconds per wall second. Lines before `--from` are written and ingested before the window opens. Each copy that grew is ingested through `POST /api/hooks/ingest-nudge`, as the Claude hooks do, at most every 250 ms. A daemon that only queues the nudge (202 `queued`) may coalesce it or skip an unchanged file without a log line, so the replay treats a queued copy as ingested once the ledger's ingest checkpoint for it reaches the copy's length. A rewrite removes a copy's last line and has it ingested before the line is appended again, which fails the append checkpoint and forces a full re-ingestion. Session transcripts are rewritten every `--rewrite-main-s` original seconds (default 5) whether or not they grew, and a subagent transcript that grew at most every `--rewrite-subagent-s` (default 90). On 10 Dec production re-ingested these two sessions in full 2174 times in 50 minutes, mostly the unchanged main transcripts: 5806137d every 1–3 s, 3c3f9fb9 (5.3k blocks, about 1.1 s each) about every 8 s. The ledger copy already holds these sessions at their original paths, so the copies get fresh session and agent ids of the same length; otherwise each copy would be ingested as an alias of the original file.
- **Request swarm.** Each route production served at least a dozen times in the 10 Dec window 04:12Z–04:57Z is requested at the rate production's log shows there, as independent Poisson arrivals that do not wait for earlier answers (`--rate-scale` multiplies every rate, for a separately labelled stress run). Issue reads (2.4/s) go a fifth to issue 91db2e1 and 2% to b696c92, as they did then, and the rest to issues drawn uniformly from the snapshot; then notice collection (1.6/s), issue search (0.2/s, including broad expressions such as `mandible issue` with the agent-failure hook's `--status open --limit 3`), instance, request queue and history, the issue list, comment writes and the session overview, and landed-open triage (nine calls, which took 5–40 s on 10 Dec). A route at production's rate can see no call in five minutes. Left out: the session children writes, which need live session rows, `POST /api/overview/review`, which needs a caller identity (the session overview stands for it), and `POST /api/requests/check`, which is refused without `maintenance:shared`.
- **Stall probe.** `daemon-stall-probe.mjs` at `--probe-interval-ms` (default 20) with no request timeout, so every health wait is measured in full.

The instance runs with role `test` and a private `HOME`, so every path it derives is inside the run directory. Its effects are ledger read and write, `request:protected` (request queue and history need it outside a preview) and `delivery:background` (the ingestion nudge). A preview cannot ingest at all; this instance can, but has no background maintenance and no host effects. The run seeds the conversation structure cache from production's, as a preview does; without it every read of a linked conversation rebuilds it from the original transcript. Reads of linked conversations still refresh the original transcripts read-only, which the report counts separately.

Take a snapshot once and reuse it, so runs compare the same data:

```sh
mandible db backup daemon-load   # prints the .db.zst it wrote P=~/.claude/projects/-Users-mll-dev-feedbax bun scripts/daemon-load.ts --snapshot <file> \ --transcript $P/3c3f9fb9-0671-4eb6-997e-6e51b92af66a \ --transcript $P/5806137d-2f34-4b39-8232-619f3ef8d7cf \ --from 2026-12-10T04:12:00Z --speed 10 > load.json
```

That is the reference run: the 10 Dec incident window of the Feedbax coordinator and its fan-out. The transcripts stay on this machine. Preparing the copy and the structure cache takes about five minutes. The run refuses to start unless the volume has room for a copy of production's ledger and structure cache plus 3 GiB, which it leaves for the production daemon on the same volume; `--keep` keeps the run directory with the daemon's log. `--checkout <dir>` runs another checkout's daemon under the same load, for example a branch under review, while the load script stays this one. `--evict` evicts the ledger copy and its WAL from the OS file cache as the window opens, with the helper described under "Reproduce cold ledger reads", so the run starts from cold ledger reads instead of a freshly written, fully cached copy; the report records the bytes evicted.

The reference run is defined by its replay speed, its request rates, and rewrites that continue for the whole window. The ingestion worker's busy share is reported, not targeted: one worker serializes all ingestion and pending changes to a copy coalesce while it is busy, and a daemon that skips unchanged transcripts ingests less of the same replay. On 7a0c49629 at `--speed 10` the worker was busy about 98% of the window; on a daemon that skips unchanged transcripts, about half.

The report (`mandible-daemon-load@1`) gives:

- `verdict`: whether the run passes, and on what. A stall record is the daemon's (`cause: daemon`) when its main thread used at least 250 ms of CPU, or one holder spent at least 250 ms in statements, lock waits or child waits; below both the main thread was waiting to be scheduled (`cause: host`), which is reported but does not fail the run. A run is contended when the 1-minute load average at the start or end of the window exceeds the core count; its health maximum and client p99 limits are then reported but not judged. Always judged: no daemon-caused stall, no `ledger_read_wait` over 50 ms, no HTTP 500 from the ingestion nudge, no source-changed error on a copy that was only appended to, and no failed or aborted request. A `ConversationSourceChangedError` counts as `rewritten` when the replay truncated the copy after its previous completed ingestion, and as `grew_only` otherwise; `verdict.source_changed.errors` lists each with its file and error;

- `health`: probe p50, p99 and maximum, the count over the stall budget and over 10 s, and the ten worst waits with their start times;
- `routes`: per swarm route, client-side p50, p99, maximum and errors;
- `ingestion`: completions, full and append counts and blocks, for the replayed copies and for other transcripts; every logged ingestion or source-snapshot failure with its time, files and error (`failure_records`), so a failing run names its site after its directory is removed; the ingestion worker's busy share (summed `ingest_duration_ms` over the window); and, for each transcript of at least 5,000 blocks, its full re-ingestions and the longest gap between them;
- `stalls`: the daemon's `daemon_event_loop_stall` records in the window;
- `reader_waits`: `ledger_read_wait` records, those over 50 ms, and the longest;
- `stalls`' records carry their `cause`;
- `holders`: when stall records name their holders (`attribution: stall_record`), every holder with the number of windows it appeared in, its summed and largest on-loop time, its SQL execution and lock-wait time, the slowest SQL of its largest window, and whether it exceeded the 250 ms budget; plus the share of stalled time no holder accounts for. Otherwise (`attribution: request_duration`) each route whose logged duration exceeded the budget; that duration includes queueing, so a route listed there was delayed by a stall or caused one.

On 10 Dec the reference run on lane 1's attribution branch (22ff78849) gave health p50 22 ms, p99 70 ms and maximum 1.0 s, and four stall records of at most 1.0 s. No holder waited on the SQLite write lock: each holder over budget was a route handler executing SQL on the main thread, led by the request queue (1.0 s) and the issue read (0.4 s per call). It does not reproduce production's stalls of 4–66 s between 04:42Z and 04:52Z, when issue searches and landed-open triage logged 2–40 s; on the snapshot those take milliseconds, so production's durations then were queueing behind a holder the run lacks. With `--evict` (1.86 GB evicted as the window opened) the same run gave health p99 57 ms and maximum 1.4 s, and one stall record of 1.3 s, held by the request queue (1.3 s of SQL) and an issue read (0.8 s); one eviction does not reproduce the multi-second stalls either.

## Route-cost sweep

`bun run route-cost-sweep` (scripts/route-cost-sweep.ts) is the per-handler budget gate. Candidate acceptance runs it before the native build.

- It opens the live ledger read-only and takes a consistent snapshot with `SqliteDatabase.backup()` (SQLite's online backup API) under `~/.cache/mandible/route-cost-sweep/`, then starts a preview daemon of the checkout on that copy. The backup preserves the source's page layout rather than compacting it, so `--evict` cold reads reflect the live ledger's layout. The saved database used to restore measurement trials and the copy of the conversation prose index use the same backup API. The preview also gets a projected copy of the conversation structure cache.
- The route list is `operations.routes` from `/api/instance`, which is the router's operation catalog.
- It runs every read route in two passes, then every database-only write route in two passes. Pass 1 is each request's first call on a daemon that has served no route yet; pass 2 is the warm call. Request parameters come from the heaviest entities in the snapshot: the busiest project, issue and umbrella, the most-versioned artifact, the largest conversation, and so on.
- It measures loop-blocking time inside the daemon: `POST /api/diagnostics/event-loop-turn` returns the largest drift of a 5 ms timer since the previous call, and the sweep calls it between requests. The timer is not a second `monitorEventLoopDelay`, because Bun backs every such monitor with one shared histogram, and resetting it would reset the health window. Each request is charged until the loop is quiet again, so background work it starts counts. Wall time does not count.
- A route reaching `HANDLER_TURN_BUDGET_MS` in the main pass is remeasured in three confirmation trials, each on its own fresh daemon. A route fails only if the same call kind (first or warm) reaches the budget in the main pass and all three confirmation trials, unless `BUDGET_EXCEPTIONS` names it and cites an issue that is open in the snapshot. Within a trial, each call kind uses the maximum across request variants and, for warm calls, later passes. The reported first-call and warm turns are the minima of these trial maxima. Confirmation stops once both observed minima are below budget: later trials cannot raise either minimum. A still-over-budget route needs all three confirmations; an unfinished sweep never qualifies.
- Every confirmation restores the single saved database from before measurement. Write confirmations start a fresh daemon and replay every exercised earlier write in `WRITES` order, unmeasured, with the main session's requests and pass numbers, then measure the target's passes. This restores prerequisites and the state of entities consumed by per-pass acknowledgements or dismissals. A failed replay aborts the sweep as an invalid confirmation trial. There are no per-route database copies: only the working copy and the pre-measurement copy.
- JSON report `mandible-route-cost-sweep@2` retains every request with its trial number (0 is the main pass), per-trial first/warm maxima, the confirmation rule, and load observations. Candidate acceptance retains the per-trial maxima for remeasured routes, including spikes discarded by confirmation. An atomic report is updated during preparation and after readings, retaining phase totals, pending routes/confirmations, completed trials and recent readings if the run fails. Each route retains its last eight readings in a partial report, with an omission count; the final report retains all requests. Report files are bounded to 1 MiB. Candidate receipts retain the partial report projection and bounded sweep/source-preview stderr before cleanup.
- It also fails on any request that does not succeed (including confirmations), invalid or obsolete budget exceptions, and on any non-GET route, or GET route with path parameters, that has neither requests nor a skip reason in `READS`/`WRITES`. Every skip says why, for example an effect a preview cannot hold, credentials, or files outside the snapshot.

Useful options:

- `--only <regex>` narrows the run to matching paths.
- `--fresh-each` starts a new daemon per route, so every route's first call is a process's first request.
- `--evict` invalidates the snapshot database and existing WAL's OS file cache before each first-call variant (macOS only). It reports cold-cache and warm loop turns without confirmation trials or timing-based gate failures. Setup, request and route-classification failures still fail the run.
- `--cpu-prof` attributes each offender's window with `cpuprofile-windows.mjs`.
- `--keep` retains the snapshot, logs and profile.
- `--budget-ms` bounds the whole sweep, including preparation and cleanup. The current ceiling remains 900000 ms; this is separate from the final qualification budget decision. Five seconds are reserved for termination, cleanup and reporting. An existing process-group supervisor owns the sweep worker, so synchronous SQLite/cache work cannot block deadline enforcement.
- `--diagnostic --budget-ms 45000` is a nonqualifying phase probe of `GET /api/requests/queue`, with at most one initial and one confirmation daemon lifetime. It reuses the catalog daemon for the initial measurement and never produces qualifying acceptance, even when the observed route is below budget. It does not enable profiling or native packaging.
- `--report-file` selects the atomic report path outside disposable scratch data.

The report records 1-minute load observations and core count as diagnostic context. Load does not delay or reject measurement. Required readings, handler-turn and event-loop-stall budgets determine qualification.

### Reproduce cold ledger reads

A freshly copied ledger is cached even in a fresh daemon. On macOS, evict its pages before measuring to reproduce a view reading data untouched for hours:

```sh
runtime_path="$(scripts/bun-runtime.sh)" export PATH="$(dirname "$runtime_path"):$PATH" "$runtime_path" run route-cost-sweep -- --evict --json > cold-route-cost.json
```

The helper `scripts/evict-file-cache.ts` uses libSystem through `bun:ffi` to map each file read-only, call `msync(MS_INVALIDATE)`, then unmap it. It requires no root access and does not change file contents. Eviction runs in the sweep process before the daemon's turn meter is reset, so its own cost is excluded. Each first-call variant evicts again; later passes do not. In this mode each read variant's warm passes immediately follow its cold call, before the next eviction can cool it again. Writes retain their prerequisite order. The JSON report adds `cold_cache_turn_ms` per route (`null` without `--evict`), and records `evict: true` and `timing_gate: false`. The text report prints the full cold table. First-call and warm fields remain available to existing report readers.

For manual verification on an existing preview, use the same helper against its ledger and WAL, then immediately request the view while the stall probe runs in another terminal:

```sh
runtime_path="$(scripts/bun-runtime.sh)" DB=/absolute/path/to/preview/mandible.db "$runtime_path" scripts/evict-file-cache.ts "$DB" if [ -f "$DB-wal" ]; then "$runtime_path" scripts/evict-file-cache.ts "$DB-wal"; fi curl --unix-socket "$SOCK" http://localhost/api/issues
```

Use the preview's socket for `SOCK`. Against production, obtain the owner's agreement before evicting the live ledger: the next reads will pay the cold I/O cost. Run `scripts/daemon-stall-probe.mjs --sample --duration 180` during that verification, then open Issues, Request and Graph. Compare request durations with coincident loop stalls; reader threads should keep cold I/O off the loop. Cache eviction cannot reproduce main-instance startup recovery or maintenance.

## Limits

- A preview runs the code under test on a projected copy of production's data (conversations active in the last 7 days, starred, session-linked or referenced), not its effects. The approvals queue skips host work (`allowExternalEffects` is false), background maintenance is off, routes that need `process:external` (such as the Projects audit's git scan) refuse, and no live agents ingest into it. A stall that depends on any of these shows on production only: find its phase there with the probe and confirm the native leaf with `--sample`.
- JSC inlines hot callees, so a small method may be charged to its caller.
- The profiler samples only while JS or native code runs on the loop thread; idle time has no samples. The printed CPU milliseconds are estimates (`samples × median interval`).
