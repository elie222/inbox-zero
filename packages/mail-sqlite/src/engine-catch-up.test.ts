import { describe, expect, it } from "vitest";
import {
  createMailEngine,
  createHostRuntime,
} from "@inboxzero/mail-core/engine";
import type { MailboxSource } from "@inboxzero/mail-core/ports/mailbox-source";
import type { ProviderChange } from "@inboxzero/mail-core/sync";
import { createNodeSqliteDriver } from "./node-sqlite";
import { createSqliteMailStore } from "./store";

const initialTimeMs = 1000;
const session = { accountId: "acc-1", generation: "g1" };

describe("engine catch-up after a long gap", () => {
  it("shows the newest mail before replaying a long change history", async () => {
    const store = await storeWithCheckpoint("h-0");
    const source = historySource({ historyPages: 40 });
    const engine = createMailEngine({
      store,
      source: source.port,
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => initialTimeMs }),
    });

    for (let run = 0; run < 3; run += 1) {
      await engine.runUntil(initialTimeMs + 2000);
    }

    expect(await inboxSubjects(store)).toContain("newest");
    expect(source.historyReads()).toBeLessThan(40);

    for (let run = 0; run < 45; run += 1) {
      await engine.runUntil(initialTimeMs + 2000);
    }

    // The newest page does not move the checkpoint, so the replay still
    // covers every older change and finishes where the history ends.
    expect(source.historyReads()).toBe(40);
    expect(source.newestPageReads()).toBe(1);
    expect(await streamCheckpoint(store)).toBe("h-40");
    expect(await inboxSubjects(store)).toEqual(
      expect.arrayContaining(["newest", "old-1", "old-39"]),
    );
    await engine.close();
  });

  it.each([
    "paused",
    "thrown",
  ] as const)("retries the newest page after a %s fetch", async (failure) => {
    const store = await storeWithCheckpoint("h-0");
    const source = historySource({
      historyPages: 40,
      failedNewestReads: 1,
      failure,
    });
    let nowMs = initialTimeMs;
    const engine = createMailEngine({
      store,
      source: source.port,
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });

    const errors: unknown[] = [];
    for (let run = 0; run < 6; run += 1) {
      // A thrown read fails the sync lane, which retries after a backoff.
      nowMs += 60_000;
      await engine.runUntil(nowMs + 2000).catch((error) => {
        errors.push(error);
      });
    }

    expect(errors.map((error) => (error as Error).message)).toEqual(
      failure === "thrown" ? ["network down"] : [],
    );

    expect(source.newestPageReads()).toBe(2);
    expect(await inboxSubjects(store)).toContain("newest");
    expect(source.historyReads()).toBeLessThan(40);
    await engine.close();
  });

  it("replays a short backlog without fetching the newest page", async () => {
    const store = await storeWithCheckpoint("h-0");
    const source = historySource({ historyPages: 2 });
    const engine = createMailEngine({
      store,
      source: source.port,
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => initialTimeMs }),
    });

    for (let run = 0; run < 4; run += 1) {
      await engine.runUntil(initialTimeMs + 2000);
    }

    expect(await streamCheckpoint(store)).toBe("h-2");
    expect(await inboxSubjects(store)).toContain("newest");
    expect(source.newestPageReads()).toBe(0);
    await engine.close();
  });

  it("reports how far the local mailbox lags the provider while catching up", async () => {
    let nowMs = 100_000;
    const store = await storeWithCheckpoint("h-0", [
      inboxMessage("seeded", 5000),
    ]);
    const engine = createMailEngine({
      store,
      source: historySource({ historyPages: 3 }).port,
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => nowMs }),
    });
    const freshness = {
      provider: "google",
      connection: "ready",
      streams: 1,
      streamsPaused: 0,
      oldestPausedStreamCaughtUpAgeMs: null,
    };

    expect(await engine.getSyncFreshness()).toEqual([
      {
        ...freshness,
        newestInboxMessageAgeMs: 95_000,
        streamsBehind: 0,
        oldestStreamCaughtUpAgeMs: null,
      },
    ]);

    await engine.runUntil(nowMs + 2000);
    nowMs += 30_000;

    expect(await engine.getSyncFreshness()).toEqual([
      {
        ...freshness,
        newestInboxMessageAgeMs: 125_000,
        streamsBehind: 1,
        oldestStreamCaughtUpAgeMs: 30_000,
      },
    ]);

    for (let run = 0; run < 4; run += 1) {
      await engine.runUntil(nowMs + 2000);
    }
    nowMs += 1000;

    expect(await engine.getSyncFreshness()).toEqual([
      {
        ...freshness,
        newestInboxMessageAgeMs: 121_000,
        streamsBehind: 0,
        oldestStreamCaughtUpAgeMs: 1000,
      },
    ]);
    await engine.close();
  });

  it("removes mail deleted during catch-up from the inbox and conversation views", async () => {
    const store = await storeWithCheckpoint("h-0", [
      inboxMessage("deleted-during-catch-up", 1000),
    ]);
    const engine = createMailEngine({
      store,
      source: deletionSource("deleted-during-catch-up"),
      executor: idleExecutor(),
      runtime: createHostRuntime({ nowMs: () => initialTimeMs }),
    });

    expect(await inboxSubjects(store)).toContain("deleted-during-catch-up");

    for (let run = 0; run < 3; run += 1) {
      await engine.runUntil(initialTimeMs + 2000);
    }

    expect(await inboxSubjects(store)).not.toContain("deleted-during-catch-up");
    const conversation = await store.readConversation(
      {
        accountId: session.accountId,
        conversationId: "c-deleted-during-catch-up",
      },
      { pageSize: 10, after: null },
    );
    expect(conversation.view.messages).toEqual([]);
    expect(await streamCheckpoint(store)).toBe("h-1");
    await engine.close();
  });
});

async function storeWithCheckpoint(
  checkpoint: string,
  changes: ProviderChange[] = [],
) {
  const store = await createSqliteMailStore(createNodeSqliteDriver());
  await store.ensureAccount({
    accountId: session.accountId,
    provider: "google",
    generation: session.generation,
  });
  await store.applySyncPage({
    ownerId: "test",
    page: {
      session,
      requestId: "seed",
      from: { streamId: "primary", generation: "g1", checkpoint: null },
      to: { streamId: "primary", generation: "g1", checkpoint },
      changes,
      requiredHydration: [],
      roundComplete: true,
    },
  });
  return store;
}

async function inboxSubjects(
  store: Awaited<ReturnType<typeof createSqliteMailStore>>,
) {
  const { view } = await store.readMailboxView({
    accountIds: [session.accountId],
    predicate: { kind: "role", role: "inbox" },
    order: "newest_first",
    pageSize: 100,
    after: null,
  });
  return view.conversations.map((conversation) => conversation.subject);
}

async function streamCheckpoint(
  store: Awaited<ReturnType<typeof createSqliteMailStore>>,
) {
  const [account] = await store.readAccountSyncStates();
  return account?.streams.find((stream) => stream.streamId === "primary")
    ?.checkpoint;
}

// Change history replays oldest first: each page holds one older change, and
// the newest message only arrives on the last page.
function historySource({
  historyPages,
  failedNewestReads = 0,
  failure = "paused",
}: {
  historyPages: number;
  failedNewestReads?: number;
  failure?: "paused" | "thrown";
}) {
  let historyReads = 0;
  let newestPageReads = 0;
  const port: MailboxSource = {
    async describe() {
      return {
        status: "ok",
        value: {
          strategy: "account_history",
          supportedChanges: ["archive"],
          maxPageSize: 50,
          maxHydrationBatch: 20,
        },
      };
    },
    async discoverScopes() {
      return {
        status: "ok",
        value: {
          scopes: [{ id: "primary", kind: "account", folderId: null }],
          nextPage: null,
        },
      };
    },
    async beginBootstrap() {
      return {
        status: "ok",
        value: {
          bootstrapId: "boot",
          enumerationToken: "newest",
          catchUpFrom: null,
        },
      };
    },
    async enumerate() {
      newestPageReads += 1;
      if (newestPageReads <= failedNewestReads) {
        if (failure === "thrown") throw new Error("network down");
        return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
      }
      return {
        status: "ok",
        value: {
          bootstrapId: "boot",
          scopeId: "primary",
          changes: [inboxMessage("newest", 10_000)],
          requiredHydration: [],
          bodies: [],
          nextPage: "older",
          catchUpFrom: null,
        },
      };
    },
    async readChanges({ position, requestId }) {
      historyReads += 1;
      const index = Number(position.checkpoint?.slice("h-".length));
      const next = index + 1;
      const last = next === historyPages;
      return {
        status: "page",
        page: {
          session,
          requestId,
          from: position,
          to: { ...position, checkpoint: `h-${next}` },
          changes: [
            last
              ? inboxMessage("newest", 10_000)
              : inboxMessage(`old-${next}`, next),
          ],
          requiredHydration: [],
          roundComplete: last,
        },
      };
    },
    async hydrate() {
      return {
        status: "ok",
        value: { changes: [], bodies: [], unresolved: [] },
      };
    },
    async readConversationMembership() {
      return { status: "ok", value: { status: "unsupported" } };
    },
    async search() {
      return { status: "unsupported" };
    },
    async readAttachment() {
      return { status: "paused", retryAfterMs: 0, reason: "unavailable" };
    },
  };
  return {
    port,
    historyReads: () => historyReads,
    newestPageReads: () => newestPageReads,
  };
}

function deletionSource(messageId: string): MailboxSource {
  return {
    ...historySource({ historyPages: 1 }).port,
    async readChanges({ position, requestId }) {
      return {
        status: "page",
        page: {
          session,
          requestId,
          from: position,
          to: { ...position, checkpoint: "h-1" },
          changes: [
            {
              kind: "message_deleted",
              key: { accountId: session.accountId, messageId },
              evidence: "deleted during catch-up",
            },
          ],
          requiredHydration: [],
          roundComplete: true,
        },
      };
    },
  };
}

function inboxMessage(
  messageId: string,
  receivedAtMs: number,
): Extract<ProviderChange, { kind: "message_patch" }> {
  return {
    kind: "message_patch",
    key: { accountId: session.accountId, messageId },
    reference: {
      provider: "google",
      messageId,
      conversationId: `c-${messageId}`,
      version: "1",
    },
    fields: {
      subject: messageId,
      preview: messageId,
      from: "sender@example.com",
      to: ["me@example.com"],
      cc: [],
      receivedAtMs,
      read: false,
      starred: false,
      folderId: "inbox",
      labelIds: ["INBOX"],
      categoryIds: [],
      roles: ["inbox"],
      hasAttachments: false,
    },
  };
}

function idleExecutor() {
  return {
    async execute() {
      return { status: "uncertain" as const, receiptId: null };
    },
    async inspect() {
      return { status: "uncertain" as const, receiptId: null };
    },
  };
}
