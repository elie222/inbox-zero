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

Keep the upgraded owner stopped while reconciling pending operations in the
preserved store against the current mailbox. Its work loop starts immediately
and can execute queued operations before sync catches up. If any operation
cannot be verified as safe to replay, leave that store offline. Start the
upgraded owner on the preserved store only after reconciliation.

## Deletion history on upgrade

A deletion session identifies one opening of the store for cache isolation.
It does not certify historical coverage. On a normal upgrade, a legacy owner
may already have advanced the checkpoint past deletes for messages it never
stored. Migration cannot reconstruct those events. The same limitation applies
after checkpoint expiry or an in-place downgrade. A fresh provider response
can still show such a message until the provider reflects the deletion.
