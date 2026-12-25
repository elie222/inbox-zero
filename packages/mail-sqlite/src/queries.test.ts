import { describe, expect, it } from "vitest";
import { readMailboxCountsFromSql } from "./mailbox-view-readers";
import { createNodeSqliteDriver } from "./node-sqlite";
import { compilePredicate } from "./queries";
import { createSqliteMailStore } from "./store";

describe("compilePredicate", () => {
  it("compiles Outlook inbox section predicates separately from categories", () => {
    expect(
      compilePredicate(
        { kind: "inbox_section", section: "focused" },
        { fts5: true, complete: true },
      ),
    ).toEqual({
      sql: "e.inbox_section = ?",
      bindings: ["focused"],
    });
  });

  it("guards scoped membership predicates by account", () => {
    expect(
      compilePredicate(
        {
          kind: "membership",
          membership: "label",
          id: "shared-id",
          accountId: "acc-1",
        },
        { fts5: true, complete: true },
      ),
    ).toEqual({
      sql: "(e.account_id = ? AND EXISTS (SELECT 1 FROM json_each(e.label_ids_json) WHERE value = ?))",
      bindings: ["acc-1", "shared-id"],
    });

    expect(
      compilePredicate(
        {
          kind: "membership",
          membership: "folder",
          id: "folder-1",
          accountId: "acc-1",
        },
        { fts5: true, complete: true },
      ),
    ).toEqual({
      sql: "(e.account_id = ? AND e.folder_id = ?)",
      bindings: ["acc-1", "folder-1"],
    });

    expect(
      compilePredicate(
        {
          kind: "membership",
          membership: "category",
          id: "CATEGORY_PROMOTIONS",
          accountId: "acc-1",
        },
        { fts5: true, complete: true },
      ),
    ).toEqual({
      sql: "(e.account_id = ? AND EXISTS (SELECT 1 FROM json_each(e.category_ids_json) WHERE value = ?))",
      bindings: ["acc-1", "CATEGORY_PROMOTIONS"],
    });
  });

  it("pins effective_conversation in no_matching_message and role-scoped FTS plans", async () => {
    const driver = createNodeSqliteDriver(":memory:");
    try {
      await createSqliteMailStore(driver);
      const captured: Array<{ sql: string; bindings: readonly unknown[] }> = [];
      await driver.read((tx) => {
        const spyingTx = {
          exec: (sql: string) => tx.exec(sql),
          execute: (sql: string, bindings?: readonly never[]) =>
            tx.execute(sql, bindings),
          query: (sql: string, bindings?: readonly never[]) => {
            if (sql.includes("effective_role_conversations")) {
              captured.push({ sql, bindings: bindings ?? [] });
            }
            return tx.query(sql, bindings);
          },
        };
        return readMailboxCountsFromSql(
          spyingTx,
          {
            accountIds: ["acc-1"],
            targets: [
              {
                id: "important",
                predicate: {
                  kind: "all",
                  predicates: [
                    { kind: "mailbox", mailbox: "inbox" },
                    {
                      kind: "no_matching_message",
                      predicate: {
                        kind: "text",
                        field: "any",
                        value: "crisp",
                        match: "term",
                      },
                    },
                  ],
                },
              },
            ],
          },
          { fts5: true, complete: true },
        );
      });

      expect(captured).toHaveLength(1);
      const { sql, bindings } = captured[0]!;
      expect(sql).toContain(
        "CROSS JOIN effective_messages e INDEXED BY effective_conversation",
      );
      expect(sql).toContain(
        "FROM effective_messages e_member INDEXED BY effective_conversation",
      );

      const plan = await driver.read((tx) =>
        tx.query(`EXPLAIN QUERY PLAN ${sql}`, bindings as never[]),
      );
      const details = plan.map((row) => String(row.detail)).join("\n");
      expect(details).toContain("SEARCH e USING INDEX effective_conversation");
      expect(details).toContain(
        "SEARCH e_member USING INDEX effective_conversation",
      );
      expect(details).not.toContain("effective_inbox_order");
      expect(details).not.toContain("sqlite_autoindex_effective_messages_1");
    } finally {
      await driver.close();
    }
  });
});
