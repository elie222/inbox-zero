import { describe, expect, it, vi } from "vitest";
import {
  decodeMailboxSyncCursor,
  encodeMailboxSyncCursor,
} from "@/utils/email/mailbox-sync";
import { createScopedLogger } from "@/utils/logger";
import type { OutlookClient } from "@/utils/outlook/client";
import { OutlookSyncFolderUnavailableError } from "@/utils/outlook/errors";
import {
  buildOutlookMailboxSyncPage,
  getOutlookMailboxSyncPage,
} from "@/utils/outlook/mailbox-sync";
import { parsedMessageMetadata } from "@/utils/mail-api/observations";

const logger = createScopedLogger("outlook-mailbox-sync-test");
const DELTA_LINK =
  "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=abc";

describe("buildOutlookMailboxSyncPage", () => {
  it("finishes an initial snapshot when Graph returns a delta cursor", () => {
    const page = buildOutlookMailboxSyncPage({
      response: {
        value: [],
        "@odata.deltaLink":
          "https://graph.microsoft.com/v1.0/me/mailFolders/archive-folder-id/messages/delta?$deltatoken=abc",
      },
      after: "2026-07-01T00:00:00.000Z",
      folderId: "archive-folder-id",
      wasSnapshot: true,
      reset: true,
      categoryMap: new Map(),
      folderIds: { inbox: "inbox-folder-id" },
    });

    expect(page.hasMore).toBe(false);
    expect(decodeMailboxSyncCursor(page.cursor, "microsoft")).toMatchObject({
      provider: "microsoft",
      folderId: "archive-folder-id",
      snapshot: false,
    });
  });

  it("returns metadata upserts, removals, and a validated delta cursor", () => {
    const page = buildOutlookMailboxSyncPage({
      response: {
        value: [
          {
            id: "message-1",
            conversationId: "thread-1",
            parentFolderId: "inbox-folder-id",
            subject: "Updated subject",
            bodyPreview: "Preview",
            receivedDateTime: "2026-07-31T10:00:00.000Z",
            isRead: false,
            hasAttachments: true,
            inferenceClassification: "other",
            flag: { flagStatus: "flagged" },
            categories: ["To Reply"],
          },
          {
            id: "message-2",
            "@removed": { reason: "deleted" },
          },
          {
            id: "message-3",
            conversationId: "thread-3",
            parentFolderId: "inbox-folder-id",
            subject: "Stale version",
          },
          {
            id: "message-3",
            "@removed": { reason: "changed" },
          },
        ],
        "@odata.deltaLink":
          "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=abc",
      },
      after: "2026-07-01T00:00:00.000Z",
      folderId: "inbox-folder-id",
      wasSnapshot: false,
      reset: false,
      categoryMap: new Map([["To Reply", "category-id"]]),
      folderIds: {
        inbox: "inbox-folder-id",
        archive: "archive-folder-id",
      },
    });

    expect(parsedMessageMetadata(page.upsertedMessages[0])).toMatchObject({
      hasAttachments: true,
      inboxSection: "other",
    });
    expect(page).toMatchObject({
      deletedMessageIds: ["message-2"],
      hasMore: false,
      removedMessageIds: ["message-3"],
      reset: false,
      upsertedMessages: [
        {
          id: "message-1",
          threadId: "thread-1",
          labelIds: ["UNREAD", "STARRED", "INBOX", "category-id"],
          textHtml: undefined,
          textPlain: undefined,
        },
      ],
    });
    expect(decodeMailboxSyncCursor(page.cursor, "microsoft")).toMatchObject({
      provider: "microsoft",
      folderId: "inbox-folder-id",
      snapshot: false,
    });
  });

  it("maps a moved message to its new folder instead of inbox", () => {
    const page = buildOutlookMailboxSyncPage({
      response: {
        value: [
          {
            id: "message-1",
            conversationId: "thread-1",
            parentFolderId: "archive-folder-id",
            subject: "Archived elsewhere",
            receivedDateTime: "2026-07-31T10:00:00.000Z",
            isRead: true,
          },
        ],
        "@odata.deltaLink":
          "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=abc",
      },
      after: "2026-07-01T00:00:00.000Z",
      folderId: "inbox-folder-id",
      wasSnapshot: false,
      reset: false,
      categoryMap: new Map(),
      folderIds: {
        inbox: "inbox-folder-id",
        archive: "archive-folder-id",
      },
    });

    expect(page.upsertedMessages).toEqual([
      expect.objectContaining({
        id: "message-1",
        labelIds: ["ARCHIVE"],
        parentFolderId: "archive-folder-id",
      }),
    ]);
  });

  it("skips messages that arrive without a conversation", () => {
    const page = buildOutlookMailboxSyncPage({
      response: {
        value: [
          { id: "message-1", isRead: true },
          { id: "message-2", conversationId: "thread-2", isRead: true },
        ],
        "@odata.deltaLink": DELTA_LINK,
      },
      after: "2026-07-01T00:00:00.000Z",
      folderId: "inbox-folder-id",
      wasSnapshot: false,
      reset: false,
      categoryMap: new Map(),
    });

    expect(page.upsertedMessages.map((message) => message.id)).toEqual([
      "message-2",
    ]);
  });
});

describe("getOutlookMailboxSyncPage", () => {
  it("accepts an advancing delta page and rejects replaying its cursor", async () => {
    const nextLink = DELTA_LINK.replace("$deltatoken=abc", "$skiptoken=next");
    const { client, requestedUrls } = createGraphClient({
      [DELTA_LINK]: { value: [], "@odata.nextLink": nextLink },
      [nextLink]: { value: [], "@odata.nextLink": nextLink },
    });
    const options = { client, logger, folderId: "inbox", limit: 20 };
    const page = await getOutlookMailboxSyncPage({
      ...options,
      cursor: encodeMailboxSyncCursor({
        version: 1,
        provider: "microsoft",
        deltaLink: DELTA_LINK,
        after: "2026-07-01T00:00:00.000Z",
        folderId: "inbox",
        snapshot: false,
      }),
    });
    expect(page.hasMore).toBe(true);
    await expect(
      getOutlookMailboxSyncPage({ ...options, cursor: page.cursor }),
    ).rejects.toThrow("pagination");
    expect(requestedUrls).toEqual([DELTA_LINK, nextLink]);
  });

  it("restarts a folder delta when Graph no longer recognizes the saved sync folder", async () => {
    const controller = new AbortController();
    const freshDeltaLink = DELTA_LINK.replace("=abc", "=fresh");
    const { client, requestedUrls, requestOptions } = createGraphClient({
      [DELTA_LINK]: Object.assign(new Error("Sync folder not found"), {
        code: "ErrorSyncFolderNotFound",
        statusCode: 404,
      }),
      "/me/mailFolders/inbox/messages/delta": {
        value: [{ id: "partial-message", isRead: true }],
        "@odata.deltaLink": freshDeltaLink,
      },
      "/me/messages/partial-message": {
        id: "partial-message",
        conversationId: "thread-1",
      },
    });

    const page = await getOutlookMailboxSyncPage({
      client,
      logger,
      cursor: encodeMailboxSyncCursor({
        version: 1,
        provider: "microsoft",
        deltaLink: DELTA_LINK,
        after: "2026-07-01T00:00:00.000Z",
        folderId: "inbox",
        snapshot: false,
      }),
      folderId: "inbox",
      limit: 20,
      signal: controller.signal,
    });

    expect(page.reset).toBe(true);
    expect(decodeMailboxSyncCursor(page.cursor, "microsoft").deltaLink).toBe(
      freshDeltaLink,
    );
    expect(requestedUrls).toEqual([
      DELTA_LINK,
      "/me/mailFolders/inbox/messages/delta",
      "/me/messages/partial-message",
    ]);
    controller.abort();
    expect(requestOptions).toHaveLength(2);
    expect(requestOptions.map(({ signal }) => signal.aborted)).toEqual([
      true,
      true,
    ]);
  });

  it.each([
    { folderId: "custom-folder", priority: "unknown" },
    { folderId: "custom-folder", priority: "non-inbox" },
    { folderId: "inbox-folder-id", priority: "high" },
    { folderId: "custom-folder", priority: "low" },
  ])("reports $priority priority when Graph also rejects the fresh delta request", async ({
    folderId,
    priority,
  }) => {
    const savedLink = DELTA_LINK.replace("/inbox/", `/${folderId}/`);
    const freshPath = `/me/mailFolders/${folderId}/messages/delta`;
    const { client, requestedUrls } = createGraphClient({
      "/me/mailFolders/inbox":
        priority === "unknown" ? {} : { id: "inbox-folder-id" },
      "/me/mailFolders/drafts": { id: "drafts-id" },
      "/me/mailFolders/archive": { id: "archive-id" },
      "/me/mailFolders/sentitems": { id: "sent-id" },
      "/me/mailFolders/deleteditems": { id: "trash-id" },
      "/me/mailFolders/junkemail":
        priority === "non-inbox" ? {} : { id: "spam-id" },
      [savedLink]: Object.assign(new Error("Sync folder not found"), {
        code: "ErrorSyncFolderNotFound",
        statusCode: 404,
      }),
      [freshPath]: Object.assign(new Error("Folder not found"), {
        code: "ErrorItemNotFound",
        statusCode: 404,
      }),
    });

    vi.spyOn(client, "getFolderIdCache").mockReturnValue(null);
    await expect(
      getOutlookMailboxSyncPage({
        client,
        logger,
        cursor: encodeMailboxSyncCursor({
          version: 1,
          provider: "microsoft",
          deltaLink: savedLink,
          after: "2026-07-01T00:00:00.000Z",
          folderId,
          snapshot: false,
        }),
        folderId,
        limit: 20,
      }),
    ).rejects.toMatchObject({
      name: OutlookSyncFolderUnavailableError.name,
      priority,
    });
    expect(requestedUrls.slice(0, 2)).toEqual([savedLink, freshPath]);
    expect(requestedUrls).toContain("/me/mailFolders/inbox");
  });

  it.each([
    "high",
    "low",
  ] as const)("recovers a saved %s priority without another folder lookup", async (priority) => {
    const folderId = priority === "high" ? "inbox-id" : "custom-id";
    const savedLink = DELTA_LINK.replace("/inbox/", `/${folderId}/`);
    const freshPath = `/me/mailFolders/${folderId}/messages/delta`;
    const { cursor } = buildOutlookMailboxSyncPage({
      response: { value: [], "@odata.deltaLink": savedLink },
      after: "2026-07-01T00:00:00.000Z",
      folderId,
      wasSnapshot: true,
      reset: true,
      categoryMap: new Map(),
      folderIds: {
        inbox: "inbox-id",
        drafts: "drafts-id",
        archive: "archive-id",
        sentitems: "sent-id",
        deleteditems: "trash-id",
        junkemail: "spam-id",
      },
    });
    const { client, requestedUrls } = createGraphClient({
      [savedLink]: Object.assign(new Error("missing"), {
        code: "ErrorSyncFolderNotFound",
        statusCode: 404,
      }),
      [freshPath]: Object.assign(new Error("missing"), { statusCode: 404 }),
    });
    vi.spyOn(client, "getFolderIdCache").mockReturnValue(null);
    await expect(
      getOutlookMailboxSyncPage({
        client,
        logger,
        cursor,
        folderId,
        limit: 20,
      }),
    ).rejects.toMatchObject({
      name: OutlookSyncFolderUnavailableError.name,
      priority,
    });
    expect(requestedUrls).toEqual([savedLink, freshPath]);
  });

  it.each([
    "deadline",
    "cancellation",
  ])("preserves a confirmed folder failure on lookup %s unless cancelled", async (trigger) => {
    const controller = new AbortController();
    const deadline = new AbortController();
    using _timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(deadline.signal);
    const folderId = "opaque-id";
    const savedLink = DELTA_LINK.replace("/inbox/", `/${folderId}/`);
    const { client, requestedUrls } = createGraphClient({
      [savedLink]: Object.assign(new Error("missing"), {
        code: "ErrorSyncFolderNotFound",
        statusCode: 404,
      }),
      [`/me/mailFolders/${folderId}/messages/delta`]: Object.assign(
        new Error("missing"),
        { statusCode: 404 },
      ),
      "/me/mailFolders/inbox": new Promise(() => {}),
    });
    vi.spyOn(client, "getFolderIdCache").mockReturnValue(null);
    const read = getOutlookMailboxSyncPage({
      client,
      logger,
      folderId,
      limit: 20,
      signal: controller.signal,
      cursor: encodeMailboxSyncCursor({
        version: 1,
        provider: "microsoft",
        deltaLink: savedLink,
        after: "2026-07-01T00:00:00.000Z",
        folderId,
        snapshot: false,
      }),
    });
    await vi.waitFor(() =>
      expect(requestedUrls).toContain("/me/mailFolders/inbox"),
    );
    if (trigger === "cancellation") {
      controller.abort();
      await expect(read).rejects.toBe(controller.signal.reason);
    } else {
      deadline.abort(new DOMException("deadline", "TimeoutError"));
      await expect(read).rejects.toMatchObject({
        name: OutlookSyncFolderUnavailableError.name,
        priority: "unknown",
      });
    }
  });

  it.each([
    "caller cancellation",
    "recovery deadline",
  ])("stops waiting for a pending folder recovery on %s", async (trigger) => {
    const controller = new AbortController();
    const deadline = new AbortController();
    using timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(deadline.signal);
    const freshPath = "/me/mailFolders/inbox/messages/delta";
    const { client, requestedUrls } = createGraphClient({
      [DELTA_LINK]: Object.assign(new Error("Sync folder not found"), {
        code: "ErrorSyncFolderNotFound",
        statusCode: 404,
      }),
      [freshPath]: new Promise(() => {}),
    });
    const read = getOutlookMailboxSyncPage({
      client,
      logger,
      cursor: encodeMailboxSyncCursor({
        version: 1,
        provider: "microsoft",
        deltaLink: DELTA_LINK,
        after: "2026-07-01T00:00:00.000Z",
        snapshot: false,
      }),
      limit: 20,
      signal: controller.signal,
    });

    await vi.waitFor(() => expect(requestedUrls).toContain(freshPath));
    expect(timeout).toHaveBeenCalledWith(5000);
    const aborter = trigger === "caller cancellation" ? controller : deadline;
    const reason = new DOMException(
      trigger,
      aborter === deadline ? "TimeoutError" : "AbortError",
    );
    aborter.abort(reason);
    await expect(read).rejects.toBe(reason);
  });

  it("reports a failed folder delta without mailbox identifiers or cursor data", async () => {
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client } = createGraphClient({});

    await expect(
      getOutlookMailboxSyncPage({
        client,
        logger: logger.with({
          email: "fixture@example.com",
          emailAccountId: "fixture-account",
          userId: "fixture-user",
          url: "/api/mail/v1/accounts/fixture-account/changes",
          requestId: "fixture-request",
        }),
        cursor: encodeMailboxSyncCursor({
          version: 1,
          provider: "microsoft",
          deltaLink: DELTA_LINK,
          after: "2026-07-01T00:00:00.000Z",
          snapshot: false,
        }),
        limit: 50,
      }),
    ).rejects.toMatchObject({ code: "ErrorItemNotFound" });

    const diagnostic = warn.mock.calls
      .map(([line]) => line)
      .find((line) => line.includes("Outlook delta request failed"));
    expect(diagnostic).toContain('"code": "ErrorItemNotFound"');
    expect(diagnostic).toContain('"checkpointAdvanced": false');
    expect(diagnostic).toContain('"requestId": "fixture-request"');
    expect(diagnostic).not.toMatch(
      /fixture@example\.com|fixture-account|fixture-user|deltatoken/,
    );
  });

  it("keeps a restored message when a delayed folder removal arrives", async () => {
    const { client, requestedUrls } = createGraphClient({
      [DELTA_LINK]: {
        value: [
          {
            id: "restored-message",
            "@removed": { reason: "deleted" },
          },
          {
            id: "permanently-deleted-message",
            "@removed": { reason: "deleted" },
          },
        ],
        "@odata.deltaLink": DELTA_LINK,
      },
      "/me/messages/restored-message": {
        id: "restored-message",
        conversationId: "restored-thread",
        parentFolderId: "inbox-folder-id",
        subject: "Restored",
        isRead: true,
      },
    });

    const page = await getOutlookMailboxSyncPage({
      client,
      logger,
      cursor: encodeMailboxSyncCursor({
        version: 1,
        provider: "microsoft",
        deltaLink: DELTA_LINK,
        after: "2026-07-01T00:00:00.000Z",
        snapshot: false,
      }),
      limit: 50,
    });

    expect(page.deletedMessageIds).toEqual(["permanently-deleted-message"]);
    expect(page.upsertedMessages).toEqual([
      expect.objectContaining({
        id: "restored-message",
        threadId: "restored-thread",
        labelIds: ["INBOX"],
      }),
    ]);
    expect(requestedUrls).toContain("/me/messages/restored-message");
    expect(requestedUrls).toContain("/me/messages/permanently-deleted-message");
  });

  it("advances past removed messages that Graph refuses to read back", async () => {
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const nextDeltaLink = DELTA_LINK.replace("=abc", "=next");
    const { client } = createGraphClient({
      [DELTA_LINK]: {
        value: [
          { id: "purged-message", "@removed": { reason: "deleted" } },
          { id: "purged-partial", isRead: true },
          { id: "full-message", conversationId: "thread-2", isRead: true },
        ],
        "@odata.deltaLink": nextDeltaLink,
      },
      "/me/messages/purged-message": Object.assign(
        new Error(
          "Access is denied. Check credentials and try again., The store ID provided isn't an ID of an item.",
        ),
        { statusCode: 403, code: "ErrorAccessDenied" },
      ),
      "/me/messages/purged-partial": Object.assign(
        new Error(
          "Access is denied. Check credentials and try again., The store ID provided isn't an ID of an item.",
        ),
        { statusCode: 403, code: "ErrorAccessDenied" },
      ),
    });

    const page = await getOutlookMailboxSyncPage({
      client,
      logger,
      cursor: encodeMailboxSyncCursor({
        version: 1,
        provider: "microsoft",
        deltaLink: DELTA_LINK,
        after: "2026-07-01T00:00:00.000Z",
        snapshot: false,
      }),
      limit: 50,
    });

    expect(page.deletedMessageIds).toEqual(["purged-message"]);
    expect(page.upsertedMessages).toEqual([
      expect.objectContaining({ id: "full-message", threadId: "thread-2" }),
    ]);
    expect(decodeMailboxSyncCursor(page.cursor, "microsoft").deltaLink).toBe(
      nextDeltaLink,
    );
  });

  it("fails the page when Graph denies access to a message that still exists", async () => {
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client } = createGraphClient({
      [DELTA_LINK]: {
        value: [{ id: "partial-message", isRead: true }],
        "@odata.deltaLink": DELTA_LINK.replace("=abc", "=next"),
      },
      "/me/messages/partial-message": Object.assign(
        new Error("Access is denied. Check credentials and try again."),
        { statusCode: 403, code: "ErrorAccessDenied" },
      ),
    });

    await expect(
      getOutlookMailboxSyncPage({
        client,
        logger,
        cursor: encodeMailboxSyncCursor({
          version: 1,
          provider: "microsoft",
          deltaLink: DELTA_LINK,
          after: "2026-07-01T00:00:00.000Z",
          snapshot: false,
        }),
        limit: 50,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("refetches delta messages that omit their conversation", async () => {
    using info = vi.spyOn(console, "log").mockImplementation(() => {});
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, requestedUrls } = createGraphClient({
      [DELTA_LINK]: {
        value: [
          { id: "partial-message", isRead: true },
          { id: "missing-message", isRead: true },
          { id: "full-message", conversationId: "thread-2", isRead: true },
        ],
        "@odata.deltaLink": DELTA_LINK.replace("=abc", "=next"),
      },
      "/me/messages/partial-message": {
        id: "partial-message",
        conversationId: "thread-1",
        subject: "Complete",
        isRead: true,
      },
    });

    const page = await getOutlookMailboxSyncPage({
      client,
      logger,
      cursor: encodeMailboxSyncCursor({
        version: 1,
        provider: "microsoft",
        deltaLink: DELTA_LINK,
        after: "2026-07-01T00:00:00.000Z",
        snapshot: false,
      }),
      limit: 50,
    });

    expect(page.upsertedMessages).toEqual([
      expect.objectContaining({
        id: "partial-message",
        threadId: "thread-1",
        subject: "Complete",
      }),
      expect.objectContaining({ id: "full-message", threadId: "thread-2" }),
    ]);
    expect(requestedUrls).not.toContain("/me/messages/full-message");
    const diagnostic = info.mock.calls
      .map(([line]) => line)
      .find((line) =>
        line.includes("Outlook delta page handled missing messages"),
      );
    expect(diagnostic).toContain('"missingMessageCount": 1');
    expect(diagnostic).toContain('"checkpointAdvanced": true');
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("Outlook delta request failed"),
    );
  });
});

function createGraphClient(responses: Record<string, unknown>) {
  const requestedUrls: string[] = [];
  const requestOptions: Array<{ signal: AbortSignal }> = [];
  const api = vi.fn((url: string) => {
    requestedUrls.push(url);
    const request = {
      select: () => request,
      header: () => request,
      filter: () => request,
      top: () => request,
      options: (options: { signal: AbortSignal }) => {
        requestOptions.push(options);
        return request;
      },
      middlewareOptions: () => request,
      get: async () => {
        if (url in responses) {
          const response = responses[url];
          if (response instanceof Error) throw response;
          return response;
        }
        throw Object.assign(new Error("Not found"), {
          statusCode: 404,
          code: "ErrorItemNotFound",
        });
      },
    };
    return request;
  });

  return {
    client: {
      getClient: () => ({ api }),
      getCategoryMapCache: () => new Map(),
      setFolderIdCache: vi.fn(),
      getFolderIdCache: () => ({
        inbox: "inbox-folder-id",
        drafts: "drafts-id",
      }),
    } as unknown as OutlookClient,
    requestedUrls,
    requestOptions,
  };
}
