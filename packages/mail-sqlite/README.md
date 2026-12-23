# @inboxzero/mail-sqlite

Shared mailbox SQL schema, parameterized queries, and transactional store.
Portable entry points do not import a platform driver. Node tests and the
desktop host use `@inboxzero/mail-sqlite/node`.

`SqliteDriver` in `./driver` is the interface those hosts implement.
`runSqliteDriverContract` checks commit, rollback, serialized writes,
transactional reads, blobs, savepoints, and close/reopen. It does not import
`node:sqlite`. Savepoints and `json_each` are required. If FTS5 is missing,
mailbox coverage reports `indexedContent: "not_requested"`. The search index is
a contentless FTS5 table (`contentless_delete`, SQLite 3.43+) that keeps no copy
of message text; `message_fts_keys` maps its rowids back to messages.

Message bodies are stored as raw-deflate BLOBs behind a one-byte format marker,
and HTML messages keep no separate text part. `MessageBodyCodec` is supplied
per runtime: the Compression Streams API by default, `nodeBodyCodec` (zlib) on
Node hosts. Bodies written before compression are converted in batched
transactions when the store opens (migration 0008).

`@inboxzero/mail-sqlite/node` uses Node file APIs.

The regular suite includes a 10k-conversation regression. Larger ingestion/query
checks are opt-in: `SCALE_TESTS=1 pnpm -F @inboxzero/mail-sqlite test src/store.test.ts`.
For isolated SQL query timings, run
`pnpm exec tsx packages/mail-sqlite/scripts/benchmark-queries.ts` from the repository root.
`packages/mail-sqlite/scripts/benchmark-body-compression.ts` measures body
storage, backfill batches, and conversation reads on a synthetic mailbox.

## Rolling back a mailbox owner

Do not run an older owner that lacks deletion tracking against an upgraded
store. It can advance the sync checkpoint past a deletion for a message that
was never stored locally. Reopening the database with the newer owner cannot
reconstruct that event from the checkpoint.

Before rollback, stop the owner and preserve a consistent SQLite backup,
including pending operations. Use an isolated store for the older owner.

Before switching back, stop the older owner and back up its isolated store.
Keep **both owners stopped** during reconciliation. Startup immediately runs
queued work, even before sync catches up.

1. Compare local drafts in both stores with the current mailbox. Carry edits
   and attachments from the isolated store into the preserved store. Keep
   both versions of conflicting drafts until the user resolves them.
2. Check pending and in-flight operations from **both** stores against the
   provider. Account for work already applied and duplicate intents across
   stores. Verify uncertain sends against sent mail and provider records.
   Never automatically replay a send whose outcome is unknown.
3. For each verified unapplied operation, record its account, source operation
   ID and disposition in a recovery log. If the preserved queue already has
   the same intent, record the matching ID and let that copy run once. For
   work found only in the isolated store, record either a user-approved
   cancellation or a named operator responsible for reissuing it. Preserve
   the required drafts, attachments, order and scheduling constraints.
4. Resume only the upgraded owner once every intent is accounted for and
   every queued operation is safe to run. Keep the isolated store offline.
   If reconciliation is unavailable or any outcome remains uncertain, keep
   both stores offline and retain their backups for recovery.
5. Before each manual reissue, recheck the provider, active queue and recovery
   log for an equivalent operation. If still unapplied and unqueued, mark the
   attempt in progress, reissue once through the normal client and record the
   resulting operation ID or provider confirmation. If interrupted, verify
   the outcome before retrying. Never replay the isolated queue.

## Deletion history on upgrade

A deletion session identifies one opening of the store for cache isolation.
It does not certify historical coverage. On a normal upgrade, a legacy owner
may already have advanced the checkpoint past deletes for messages it never
stored. Migration cannot reconstruct those events. The same limitation applies
after checkpoint expiry or an in-place downgrade. A fresh provider response
can still show such a message until the provider reflects the deletion.

For messages never stored locally, opening the store prunes deletion records
older than 30 days. This bounds retention of message IDs. The 30-day window
is a local storage policy, not a provider consistency guarantee. After pruning,
the preview uses a fresh provider read and cannot suppress a stale result
based on the expired record.
