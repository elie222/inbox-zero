import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SqliteDriver } from "@inboxzero/mail-sqlite/driver";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSlowSqliteQueryLogger,
  instrumentDriver,
  type SlowSqliteQuery,
} from "./sqlite";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("desktop sqlite slow query instrumentation", () => {
  it("records only statements at or above the threshold without logging bindings", async () => {
    let clock = 0;
    const slow: SlowSqliteQuery[] = [];
    const driver: SqliteDriver = {
      close: async () => undefined,
      async read(work) {
        return work({
          exec: async () => undefined,
          execute: async () => ({ changedRows: 0 }),
          async query() {
            clock += 150;
            return [{ id: "1" }, { id: "2" }];
          },
        });
      },
      async write(work) {
        return work({
          exec: async () => undefined,
          async execute() {
            clock += 20;
            return { changedRows: 1 };
          },
          query: async () => [],
        });
      },
    };

    const wrapped = instrumentDriver(driver, {
      onSlowQuery: (entry) => slow.push(entry),
      slowQueryThresholdMs: 100,
      nowMs: () => clock,
    });

    await wrapped.read((tx) =>
      tx.query("SELECT  account_id\n  FROM   messages WHERE from_address = ?", [
        "secret@example.com",
      ]),
    );
    await wrapped.write((tx) =>
      tx.execute("UPDATE operations SET status = ?", ["succeeded"]),
    );

    expect(slow).toHaveLength(1);
    expect(slow[0]).toMatchObject({
      kind: "read",
      op: "query",
      durationMs: 150,
      rowCount: 2,
      sql: "SELECT account_id FROM messages WHERE from_address = ?",
    });
    expect(JSON.stringify(slow[0])).not.toContain("secret@example.com");
  });

  it("writes JSONL entries, rotates when exceeding maxBytes, and drains recent entries", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "iz-slow-sql-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "mailbox.sqlite");
    const logger = createSlowSqliteQueryLogger(dbPath, {
      maxBytes: 120,
      maxBuffered: 2,
    });

    const entry = (sql: string, durationMs: number): SlowSqliteQuery => ({
      at: "2026-12-24T20:00:00.000Z",
      kind: "read",
      op: "query",
      durationMs,
      rowCount: 5,
      sql,
    });

    logger.record(entry("SELECT 1", 120));
    logger.record(entry("SELECT 2", 240));
    logger.record(entry("SELECT 3", 360));
    await logger.flush();

    expect(logger.recent().map((item) => item.sql)).toEqual([
      "SELECT 2",
      "SELECT 3",
    ]);
    expect(logger.drain().map((item) => item.sql)).toEqual([
      "SELECT 2",
      "SELECT 3",
    ]);
    expect(logger.drain()).toEqual([]);

    const currentLog = await readFile(logger.logFile, "utf8");
    expect(currentLog).toContain("SELECT 3");
    const prevLog = await readFile(
      path.join(dir, "logs", "slow-sqlite.prev.jsonl"),
      "utf8",
    );
    expect(prevLog).toContain("SELECT 2");
  });

  it("still calls onTransaction when onSlowQuery is omitted", async () => {
    const onTransaction = vi.fn();
    let clock = 0;
    const driver: SqliteDriver = {
      close: async () => undefined,
      async read(work) {
        clock += 12;
        return work({
          exec: async () => undefined,
          execute: async () => ({ changedRows: 0 }),
          query: async () => [],
        });
      },
      async write(work) {
        return work({
          exec: async () => undefined,
          execute: async () => ({ changedRows: 0 }),
          query: async () => [],
        });
      },
    };

    const wrapped = instrumentDriver(driver, {
      onTransaction,
      nowMs: () => clock,
    });
    await wrapped.read((tx) => tx.query("SELECT 1"));

    expect(onTransaction).toHaveBeenCalledWith("read", 12);
  });
});
