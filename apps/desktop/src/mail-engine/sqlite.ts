import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { MAX_CONVERSATION_PAGE_SIZE } from "@inboxzero/mail-core/queries";
import {
  nodeBodyCodec,
  openOrQuarantineNodeMailbox,
  nodeMailCrypto,
} from "@inboxzero/mail-sqlite/node";
import type {
  SqliteDriver,
  SqlTransaction,
} from "@inboxzero/mail-sqlite/driver";
import { createSqliteMailStore } from "@inboxzero/mail-sqlite/store";
import { createHostRuntime } from "@inboxzero/mail-core/engine";
import type { MailStore } from "@inboxzero/mail-core/ports/mail-store";

export const SLOW_SQLITE_QUERY_THRESHOLD_MS = 100;
const MAX_SQL_LOG_LENGTH = 240;
const MAX_BUFFERED_SLOW_QUERIES = 50;
const MAX_PENDING_SLOW_QUERY_WRITES = 100;
const MAX_SLOW_QUERY_LOG_BYTES = 2 * 1024 * 1024;

export type SqliteTransactionTimer = (
  kind: "read" | "write",
  durationMs: number,
) => void;

export type SlowSqliteQuery = {
  at: string;
  kind: "read" | "write";
  op: "query" | "execute" | "exec";
  durationMs: number;
  rowCount?: number;
  sql: string;
};

export type SlowSqliteQueryObserver = (entry: SlowSqliteQuery) => void;

export async function createDesktopMailStore(
  path: string,
  onTransaction?: SqliteTransactionTimer,
  options?: {
    onSlowQuery?: SlowSqliteQueryObserver;
    slowQueryThresholdMs?: number;
  },
): Promise<MailStore> {
  const { driver } = await openOrQuarantineNodeMailbox(path);
  const instrumented =
    onTransaction || options?.onSlowQuery
      ? instrumentDriver(driver, {
          onTransaction,
          onSlowQuery: options?.onSlowQuery,
          slowQueryThresholdMs: options?.slowQueryThresholdMs,
        })
      : driver;
  return createSqliteMailStore(instrumented, {
    runtime: createHostRuntime(nodeMailCrypto()),
    bodyCodec: nodeBodyCodec,
    readerPageLimit: MAX_CONVERSATION_PAGE_SIZE,
  });
}

export { nodeMailCrypto };

// Timed from the call, so a transaction queued behind others on its connection
// counts the wait the caller actually felt.
export function instrumentDriver(
  driver: SqliteDriver,
  options: {
    onTransaction?: SqliteTransactionTimer;
    onSlowQuery?: SlowSqliteQueryObserver;
    slowQueryThresholdMs?: number;
    nowMs?: () => number;
  },
): SqliteDriver {
  const thresholdMs =
    options.slowQueryThresholdMs ?? SLOW_SQLITE_QUERY_THRESHOLD_MS;
  const nowMs = options.nowMs ?? (() => performance.now());

  const wrapTransaction = (
    kind: "read" | "write",
    tx: SqlTransaction,
  ): SqlTransaction => {
    const onSlowQuery = options.onSlowQuery;
    if (!onSlowQuery) return tx;

    const recordIfSlow = (
      op: SlowSqliteQuery["op"],
      sql: string,
      startedAt: number,
      rowCount?: number,
    ) => {
      const durationMs = Math.round((nowMs() - startedAt) * 10) / 10;
      if (durationMs < thresholdMs) return;
      onSlowQuery({
        at: new Date().toISOString(),
        kind,
        op,
        durationMs,
        ...(rowCount !== undefined ? { rowCount } : {}),
        sql: sanitizeSql(sql),
      });
    };

    return {
      async exec(sql) {
        const startedAt = nowMs();
        try {
          return await tx.exec(sql);
        } finally {
          recordIfSlow("exec", sql, startedAt);
        }
      },
      async execute(sql, bindings) {
        const startedAt = nowMs();
        let changedRows: number | undefined;
        try {
          const result = await tx.execute(sql, bindings);
          changedRows = result.changedRows;
          return result;
        } finally {
          recordIfSlow("execute", sql, startedAt, changedRows);
        }
      },
      async query(sql, bindings) {
        const startedAt = nowMs();
        let rowCount: number | undefined;
        try {
          const rows = await tx.query(sql, bindings);
          rowCount = rows.length;
          return rows;
        } finally {
          recordIfSlow("query", sql, startedAt, rowCount);
        }
      },
    };
  };

  const timed = <T>(kind: "read" | "write", run: () => Promise<T>) => {
    const startedAt = nowMs();
    return run().finally(() =>
      options.onTransaction?.(kind, nowMs() - startedAt),
    );
  };

  return {
    close: () => driver.close(),
    read: (work) =>
      timed("read", () =>
        driver.read((tx) => work(wrapTransaction("read", tx))),
      ),
    write: (work) =>
      timed("write", () =>
        driver.write((tx) => work(wrapTransaction("write", tx))),
      ),
  };
}

export function createSlowSqliteQueryLogger(
  databasePath: string,
  options?: { maxBytes?: number; maxBuffered?: number },
) {
  const maxBytes = options?.maxBytes ?? MAX_SLOW_QUERY_LOG_BYTES;
  const maxBuffered = options?.maxBuffered ?? MAX_BUFFERED_SLOW_QUERIES;
  const logDir = path.join(path.dirname(databasePath), "logs");
  const logFile = path.join(logDir, "slow-sqlite.jsonl");
  const prevLogFile = path.join(logDir, "slow-sqlite.prev.jsonl");
  const recent: SlowSqliteQuery[] = [];
  let dirReady = false;
  let pendingWrites = 0;
  let writeChain = Promise.resolve();

  const appendEntry = async (line: string) => {
    try {
      if (!dirReady) {
        await mkdir(logDir, { recursive: true });
        dirReady = true;
      }
      const info = await stat(logFile).catch(() => null);
      if (info && info.size >= maxBytes) {
        // Let rotation failures abort this append so the log stays bounded.
        await rename(logFile, prevLogFile);
      }
      await appendFile(logFile, line, "utf8");
    } catch {
      // Never let diagnostic logging disrupt the mail engine.
    } finally {
      pendingWrites = Math.max(0, pendingWrites - 1);
    }
  };

  return {
    logFile,
    record(entry: SlowSqliteQuery) {
      if (recent.length >= maxBuffered) recent.shift();
      recent.push(entry);
      if (pendingWrites >= MAX_PENDING_SLOW_QUERY_WRITES) return;
      pendingWrites += 1;
      const line = `${JSON.stringify(entry)}\n`;
      writeChain = writeChain.then(() => appendEntry(line));
    },
    recent(): SlowSqliteQuery[] {
      return [...recent];
    },
    drain(): SlowSqliteQuery[] {
      return recent.splice(0, recent.length);
    },
    flush(): Promise<void> {
      return writeChain;
    },
  };
}

function sanitizeSql(sql: string): string {
  const collapsed = sql.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_SQL_LOG_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_SQL_LOG_LENGTH - 1)}…`;
}
