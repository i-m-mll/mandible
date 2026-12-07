# Conversation search

## Indexed search

The default `GET /api/conversations/search`, and the list and sidebar routes with `full_text=true`, answer synchronously from the prose index (`src/conversations/prose-index.ts`). The index holds conversation titles and user, assistant and plan text, masked, in a contentless FTS5 table; it holds no bodies. The ingestion worker is its only writer: each publication updates it, and a newest-first backfill covers the rest. Previews and other non-production ledgers keep their index files beside their own state (`MANDIBLE_CONVERSATION_CACHE_DIR` for previews).

A query's words match independently and a double-quoted segment matches as a phrase. The dedicated route ranks conversations whose title contains the whole query first, then by the number of query terms matched, then by BM25, then newest first; a title match is found even before its conversation is indexed. Each result carries the best-matching block, read from the verified source for its snippet, or `block: null` with the title as snippet. Without `role`, a block whose source read does not finish within 250 ms is returned as its index reference, `{id, position}`, with `snippet: null`. `role` keeps only hits in that role's messages. The list and sidebar routes keep their own order and admit conversations that match every term; a sidebar row carries `search_target` for its best-matching block.

Responses carry `coverage: { eligible, indexed, unindexed }`: conversations with a current source, those indexed at that source version with a ready structure generation, and the rest. Coverage is recomputed only when the ledger or the index has committed since the previous query.

## Exact scan

`exact=true` on the dedicated route runs a literal, case-insensitive substring scan of every candidate transcript, tool output included, as a worker-owned job. The shared HTTP response union is `FullTextSearchResponse<T>` in `src/conversations/full-text-search-contract.ts`; the CLI's `--exact` polls it with progress on stderr.

The first request returns HTTP 202 before corpus enumeration or preparation. A pending response carries `search_id`, `observer_token`, phase, monotone progress and `retry_after_ms`. It carries no results or totals. Poll the same route with the same normalized filters plus `search_id` and `observer_token`. `cancel=true` releases that observer. Pending observer leases renew for 30 seconds; they govern disposable work and have no relationship to user access.

HTTP 200 `complete` carries the results, search/snapshot identity and coverage. A job stops at the requested page's match count (`stopped: "match_limit"`) or at its deadline, 20 s from admission unless `deadline_ms` says otherwise (`stopped: "deadline"`), with the matches it read. The deadline interrupts the parse of a single transcript. HTTP 409 `incomplete`, `superseded` or `expired` carries a typed reason and coverage facts, without totals.

Equivalent active requests share one job. Omitting `search_id` after completion starts a fresh snapshot; existing-ID requests reuse the completed snapshot. Admission permits one active corpus and eight queued keys. The worker prepares source readiness through the ingestion actor at background priority, then parses at most four transcripts concurrently. Nothing is retained between searches. Unknown, unreadable or unsupported sources cannot prove a negative, and coverage names them.

Snapshots retain eligible IDs, source versions, first-match block references and frozen display metadata, never bodies; at most four completed snapshots within a 32 MiB metadata budget, each expiring after five idle minutes. A page physically reverifies only the sources it displays and drops any that became unreadable. A credential redaction change supersedes every snapshot. Worker loss expires its snapshots; the CLI resubmits once after `snapshot_expired` or `worker_restarted`.
