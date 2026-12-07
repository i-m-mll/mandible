# Compact conversation cache

The cache is a derived SQLite/WAL index of provider-native transcripts. Native logs remain authoritative; the ledger owns source versions, position spaces and availability. The current physical format is v21. This changes no ledger schema, source identity, user setting or position-space identity.

## Stored facts

The cache stores source coordinates and typed facts needed to plan a conversation without hydrating every body. It does not store renderer objects or transcript copies.

| Purpose | Stored facts |
| --- | --- |
| Generation ownership | One lineage per conversation and parser/normalization epochs, with ready state; the source versions it serves, each with its block count and supersession time; provider/native session scope. |
| Source lookup | Ordered block positions, role/type/parent, native byte locations, native identity components and unchanged 32-byte revision digests. |
| Activity presentation | Typed activity/status/detail flags, operation observations, execution/continuation provenance, forwarding ownership and disclosure recipes. Headers and icons are derived at the consuming boundary. |
| Operation targets | Ordered typed thread, pending-thread and parent-scoped subagent identities with authored label hints. Canonical titles and navigation resolve separately from ledger metadata. |
| Result ownership | Tool-result aliases and operation attribution, including explicit opaque results when a wrapper transforms its output. |

Variable collections use owned child tables. Long messages, commands, scripts and results stay in native logs and are acquired for requested bodies. Every owned table is WITHOUT ROWID, keyed by generation and position first. Provider native ids, turn ids and message ids are stored once per generation in `cache_native_ids`, keyed by the first 8 bytes of the value's SHA-256, so a writer never reads the table; a key whose stored value differs is refused as a collision. Low-cardinality labels (item kind, basis, model, tool name and kind, status, operation, native name) are integer codes into one file-wide `cache_dictionary`. The table inventory in `src/conversations/index-storage.ts` names each owned table's position column and dictionary columns; preview projection uses it to copy an exact prefix and re-encode dictionary codes for the destination file.

One normalized observation drives compact, grouped, live and hydrated presentation. Hydration supplies bodies without changing the operation's identity or consuming its first disclosure click. Late tool receipts and live overlays reconcile through the same observation contract. Indexed facts are historical: a frame that reported itself running presents as unknown execution unless the live session confirms it.

## Publication and acquisition

A source version is a prefix of its lineage. A first build writes a new lineage in batches, readable only once its rows commit with a ready marker. A rewritten source, or one parsed under new epochs, gets a new lineage. Every read resolves its version to a lineage and block count and bounds every owned table by it. The cache commits before the guarded ledger source-pointer update; the two WAL databases do not share a transaction.

A block is a function of its own record and the records before it; a later record never edits an earlier block. A result carries its own execution evidence and targets, each cell continuation keeps its own frame's state, and an echoed client id is an intent addressed to the prompt's position (`cache_blocks.client_intent_id`, overlaid on the block at hydration). Appended records link to earlier blocks through a resolver over the cache: a tool call by native id, and an open Codex cell by cell id in `cache_tool_links`.

Display facts come from a left fold over blocks. Each version stores where the fold must restart for a longer transcript: the earliest still-open node (`resume_position`) and the bounded fold state there (the last rendered native turn). It also stores the bounded parser state the version's records leave in effect for the next records: a Codex user message awaiting its echoed intent, and the model the first `turn_context` named. Bounded scalars go in these seeds; keyed state that grows goes in rows read through the resolver. An append from version P re-reads P's blocks from P's resume position through their native offsets, folds them with P's seed followed by the new blocks, replaces the derived facts from the resume position on, and writes block rows only past P's block count. Stored blocks are immutable, so an append's display facts equal a one-pass build's at every split point.

A lineage longer than P holds a continuation whose ledger publication failed. An append compares each block it overlaps with the stored revision and record range: when all match, it skips them and continues from the lineage's latest version; on any mismatch, or when the incoming blocks end inside the continuation, the lineage is deleted and the conversation is rebuilt in one pass.

Selected conversation preparation uses the existing serialized ingestion owner to rebuild the exact required generation from native logs. It does not publish an empty conversation while preparing. Complete plans and bounded reads use the same facts and identity constructors.

## Retention

A version superseded by an append, or by a new lineage, stays readable for 10 minutes; a reader admitted earlier holds its own WAL snapshot. A sweep in the ingestion worker every 5 minutes deletes versions superseded longer than that, lineages left with no version, abandoned builds, and lineages of conversations the ledger no longer has. The ledger's current versions are always retained. Deleting a version moves no rows; the rows go with their lineage.

Preview extraction takes a consistent read snapshot and copies only compatible generations matching the projected ledger, with required owned-row closure. It writes a bounded private staging file and atomically publishes it after validation. A compatible existing private cache is retained. There is no copy-the-entire-cache step.

## Location and obsolete formats

`conversationStructureCachePath` (`src/conversations/structure-cache-path.ts`) owns the cache's location:

1. `MANDIBLE_CONVERSATION_STRUCTURE_DB`, or an explicit cache path, wins. Previews use it to give each preview its own cache.
2. The production ledger's cache is `~/.cache/mandible/conversations/structure.v<N>.db`, under the disposable root (`getMandibleCacheDir`), outside the durable root and its backups.
3. Any other ledger keeps its cache beside itself, as `<ledger>.conversation-structure.db.v<N>`, so distinct ledgers never share a cache file.

The physical name carries the format, so a runtime never opens another format's file. When the production writer opens the cache, it unlinks every family that is not the current format, in both locations, together with historical transition receipts. The runtime reads and writes v21 only and never converts older files; generations are rebuilt from native logs.

## Evidence and acceptance

Sparse checks cover publication completeness, exact source identity and result ownership, appends at every record boundary of Claude and Codex transcripts against a one-pass parse and build (blocks, hydration and decoded facts), a window holding a call without its result, continuation or rebuild after an unpublished continuation, append writes independent of conversation length, the retention window, native id collisions, selective projection, unknown-schema refusal, the location rule and removal of obsolete families. `scripts/bun-runtime.sh --exec scripts/append-split-check.ts` checks the same split property over a hash-selected sample of the local Claude and Codex transcripts (default 1/16, three random splits each), in a private runtime root, and reports native turn ids that recur after another turn began. Browser acceptance covers cold historical disclosure, ongoing-to-terminal updates, target navigation and scroll continuity. Tests do not pin header copy, icons or component shape.
