# Database tests

Tests that run against a real Postgres instead of a mocked Prisma client.

Use this tier when the behaviour under test *is* the database: unique
constraints, conditional `updateMany` count guards, `onDelete` behaviour,
partial-index semantics. A mocked Prisma can only confirm that the mock matches
your mental model of Postgres, which is exactly the assumption these bugs hide
in.

Everything else belongs in a unit test (mocked) or an integration test
(emulator-backed). See `.claude/skills/testing/`.

## Running

The default unit run skips these tests. On PRs and pushes to main, the
[Run Tests workflow](../../../../.github/workflows/test.yml) runs only
`shared-conversations` and `snoozed-thread-scheduler` on shard 1.
The [Database tests workflow](../../../../.github/workflows/database-tests.yml)
runs every file nightly at 03:17 UTC and on manual dispatch. Files run serially
because they share a database and some tests scan entire tables.

Use a fresh disposable PostgreSQL 15 database. Tests delete rows, and newer
PostgreSQL versions can mask whitespace escape bugs in the group item migration.
The test migration config ignores application `.env` defaults. Both migrations
and fixtures require an explicit PostgreSQL `DATABASE_URL` on `localhost`,
`127.0.0.1` or `[::1]`, without query parameters. Use a database named `test`
or ending in `_test`. Verify the port serves a disposable instance before running.

If set in your shell or `apps/web/.env.test`, `DIRECT_URL`, `DATABASE_URL_UNPOOLED`,
`PREVIEW_DATABASE_URL`, `PREVIEW_DATABASE_URL_UNPOOLED` and `DATABASE_URL`
must match the exported URL exactly.

From the repository root, adjust the loopback address and port below.
The subshell keeps the test URL local to these commands.

```bash
(
set -e
export DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5433/inboxzero_test"
pnpm -F inbox-zero-ai exec prisma migrate deploy --config prisma.test-db.config.ts
pnpm -F inbox-zero-ai test-db --no-file-parallelism
)
```

`test-db` sets `RUN_DB_TESTS=true`. To run one file, append its path relative
to `apps/web`, for example `__tests__/db/shared-conversations.test.ts`.

## Conventions

- Seed the rows the test needs in `beforeEach` and delete them again, rather
  than relying on a shared fixture. Each test should be able to run alone.
- Mock the outside world (bot providers, calendar APIs, queues) and leave the
  database real. `fake-bot-provider.ts` is the in-memory `MeetingBotProvider`.
- Assert on rows read back from the database, not on mock calls, wherever the
  point of the test is a persisted state transition.
