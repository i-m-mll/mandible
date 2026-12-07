# Compact conversation cache

The cache is a derived SQLite/WAL index of provider-native transcripts. Native logs remain authoritative; the ledger owns source versions, position spaces and availability. The current physical format is v20. This changes no ledger schema, source identity, user setting or position-space identity.

## Stored facts

The cache stores source coordinates and typed facts needed to plan a conversation without hydrating every body. It does not store renderer objects or transcript copies.

| Purpose | Stored facts |
| --- | --- |
| Generation ownership | Exact conversation/source version, parser and normalization epochs, provider/native session scope, row counts and ready state. |
| Source lookup | Ordered block positions, role/type/parent, native byte locations, native identity components and unchanged 32-byte revision digests. |
| Activity presentation | Typed activity/status/detail flags, operation observations, execution/continuation provenance, forwarding ownership and disclosure recipes. Headers and icons are derived at the consuming boundary. |
| Operation targets | Ordered typed thread, pending-thread and parent-scoped subagent identities with authored label hints. Canonical titles and navigation resolve separately from ledger metadata. |
| Result ownership | Tool-result aliases and operation attribution, including explicit opaque results when a wrapper transforms its output. |

Variable collections use owned child tables. Long messages, commands, scripts and results stay in native logs and are acquired for requested bodies. Small composite numeric keys use WITHOUT ROWID tables; variable-length values use rowid storage to avoid large-key overflow. Shared schema and copy helpers own table inventory, generation closure and selective preview projection.

One normalized observation drives compact, grouped, live and hydrated presentation. Hydration supplies bodies without changing the operation's identity or consuming its first disclosure click. Late tool receipts and live overlays reconcile through the same observation contract.

## Publication and acquisition

A generation becomes readable only when its header and owned rows commit with a ready marker. Incomplete or unreferenced generations are disposable. The cache commits before the guarded ledger source-pointer update; the two WAL databases do not share a transaction.

Selected conversation preparation uses the existing serialized ingestion owner to rebuild the exact required generation from native logs. It does not publish an empty conversation while preparing. Normal appends reuse their proven prefix and update affected owners when results arrive later. Complete plans and bounded reads use the same facts and identity constructors.

Preview extraction takes a consistent read snapshot and copies only compatible generations matching the projected ledger, with required owned-row closure. It writes a bounded private staging file and atomically publishes it after validation. A compatible existing private cache is retained. There is no copy-the-entire-cache step.

## Location and obsolete formats

`conversationStructureCachePath` (`src/conversations/structure-cache-path.ts`) owns the cache's location:

1. `MANDIBLE_CONVERSATION_STRUCTURE_DB`, or an explicit cache path, wins. Previews use it to give each preview its own cache.
2. The production ledger's cache is `~/.cache/mandible/conversations/structure.v<N>.db`, under the disposable root (`getMandibleCacheDir`), outside the durable root and its backups.
3. Any other ledger keeps its cache beside itself, as `<ledger>.conversation-structure.db.v<N>`, so distinct ledgers never share a cache file.

The physical name carries the format, so a runtime never opens another format's file. When the production writer opens the cache, it first adopts a v20 family left beside the ledger by renaming it into place (sidecars before the main file), and then unlinks every family that is not the current format, in both locations, together with historical transition receipts. Adoption costs no rebuild; a family that cannot be renamed, or a generation lost with a WAL, is rebuilt on demand. Formats v18 and v19 cannot supply the enriched observation and provider facts required by v20, so the runtime reads and writes v20 only and never converts older files.

## Evidence and acceptance

Sparse checks cover publication completeness, exact source identity and result ownership, append/late-result reconciliation, selective projection, unknown-schema refusal, the location rule, adoption of a ledger-adjacent family and removal of obsolete families. Browser acceptance covers cold historical disclosure, ongoing-to-terminal updates, target navigation and scroll continuity. Tests do not pin header copy, icons or component shape.

Co-Authored-By: Codex (GPT) <codex@openai.com>
