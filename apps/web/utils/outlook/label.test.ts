import { publishArchive } from "@inboxzero/tinybird";
import type { OutlookCategory } from "@microsoft/microsoft-graph-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveLabelNameAndId } from "@/utils/label/resolve-label";
import type { EmailProvider } from "@/utils/email/types";
import type { OutlookClient } from "@/utils/outlook/client";
import { createTestLogger } from "@/__tests__/helpers";
import { MailFolderNotFoundError } from "@/utils/email/not-found-errors";
import {
  archiveThread,
  createLabel,
  getLabel,
  getOrCreateLabels,
  labelThread,
  markImportantMessage,
  markReadThread,
  markStarredMessage,
  unarchiveThread,
  untrashThread,
  updateMessageCategories,
} from "./label";

const mockGetFolderIds = vi.fn();

vi.mock("@inboxzero/tinybird", () => ({ publishArchive: vi.fn() }));

vi.mock("@/utils/outlook/message", () => ({
  getFolderIds: (...args: Parameters<typeof mockGetFolderIds>) =>
    mockGetFolderIds(...args),
}));

vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return {
    ...actual,
    env: {
      ...actual.env,
      AXIOM_TOKEN: undefined,
      NEXT_PUBLIC_LOG_SCOPES: undefined,
    },
  };
});

describe("createLabel", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    "Category already exists",
    "Unexpected provider failure",
  ])("does not classify a category name as an account failure: %s", async (message) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = createMockOutlookClient(
      vi.fn().mockReturnValue({
        post: vi.fn().mockRejectedValue(new Error(message)),
        get: vi.fn().mockResolvedValue({ value: [] }),
      }),
    );

    await expect(
      resolveLabelNameAndId({
        label: "invalid_grant",
        emailProvider: {
          getLabelByName: vi.fn().mockResolvedValue(null),
          createLabel: (name: string) =>
            createLabel({ client, name, logger: createTestLogger() }),
        } as unknown as EmailProvider,
      }),
    ).resolves.toEqual({ label: "invalid_grant", labelId: null });

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Error resolving label"),
    );
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("Error resolving label"),
    );
  });

  it("sanitizes comma-containing category names before Graph API call", async () => {
    const post = vi.fn().mockResolvedValue({
      id: "cat-1",
      displayName: "Notification property update",
      color: "preset1",
    } satisfies OutlookCategory);
    const api = vi.fn().mockReturnValue({ post });
    const client = createMockOutlookClient(api);

    const created = await createLabel({
      client,
      name: "Notification, property update",
      logger: createTestLogger(),
    });

    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: "Notification property update",
      }),
    );
    expect(created.displayName).toBe("Notification property update");
    expect(client.invalidateCategoryMapCache).toHaveBeenCalledTimes(1);
  });
});

describe("getLabel", () => {
  it("matches existing category names using sanitized normalization", async () => {
    const api = vi.fn().mockReturnValue({
      get: vi.fn().mockResolvedValue({
        value: [
          {
            id: "cat-2",
            displayName: "System Notification Property Update",
          },
        ],
      }),
    });
    const client = createMockOutlookClient(api);

    const label = await getLabel({
      client,
      name: "system notification, property update",
    });

    expect(label?.id).toBe("cat-2");
  });
});

describe("getOrCreateLabels", () => {
  it("rejects raw input names that normalize to the same Outlook key", async () => {
    const api = vi.fn();
    const client = createMockOutlookClient(api);

    await expect(
      getOrCreateLabels({
        client,
        names: ["Finance, Updates", "Finance Updates"],
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("normalize to the same value");

    expect(api).not.toHaveBeenCalled();
  });

  it("throws when multiple existing categories share the same normalized key", async () => {
    const get = vi.fn().mockResolvedValue({
      value: [
        { id: "cat-1", displayName: "Finance-Updates" },
        { id: "cat-2", displayName: "Finance Updates" },
      ] satisfies OutlookCategory[],
    });
    const post = vi.fn();
    const api = vi.fn().mockReturnValue({ get, post });
    const client = createMockOutlookClient(api);

    await expect(
      getOrCreateLabels({
        client,
        names: ["Finance Updates"],
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Ambiguous Outlook category match");

    expect(post).not.toHaveBeenCalled();
  });
});

// Graph returns a conversation 10 messages at a time unless asked for more, so
// these threads span two pages to prove the later messages are not skipped.
const SECOND_PAGE_LINK =
  "https://graph.microsoft.com/v1.0/me/messages?$skip=100";

describe("archiveThread", () => {
  it("archives every message in a thread that spans more than one page", async () => {
    const { client, post, postedPaths } = createPagingClient([
      { value: [{ id: "m1" }, { id: "m2" }], next: SECOND_PAGE_LINK },
      { value: [{ id: "m3" }] },
    ]);

    await archiveThread({
      client,
      threadId: "thread-1",
      ownerEmail: "user@example.com",
      actionSource: "user",
      logger: createTestLogger(),
    });

    expect(post).toHaveBeenCalledWith({ destinationId: "archive" });
    expect(postedPaths).toEqual([
      "/me/messages/m1/move",
      "/me/messages/m2/move",
      "/me/messages/m3/move",
    ]);
  });

  it("fails without archiving part of the thread when a later page fails", async () => {
    const { client, post } = createPagingClient([
      { value: [{ id: "m1" }], next: SECOND_PAGE_LINK },
      { error: Object.assign(new Error("Access denied"), { statusCode: 403 }) },
    ]);

    await expect(
      archiveThread({
        client,
        threadId: "thread-1",
        ownerEmail: "user@example.com",
        actionSource: "user",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Access denied");

    expect(post).not.toHaveBeenCalled();
  });

  it("reports a destination folder that belongs to another mailbox", async () => {
    const { client, post } = createPagingClient([
      {
        error: Object.assign(
          new Error("Item 'old-id' doesn't belong to the targeted mailbox"),
          { statusCode: 404, code: "ErrorInvalidMailboxItemId" },
        ),
      },
    ]);

    await expect(
      archiveThread({
        client,
        threadId: "thread-1",
        ownerEmail: "user@example.com",
        actionSource: "automation",
        folderId: "old-id",
        logger: createTestLogger(),
      }),
    ).rejects.toBeInstanceOf(MailFolderNotFoundError);

    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    { statusCode: 403, code: "ErrorAccessDenied", moved: "fails" },
    { statusCode: 404, code: "ErrorItemNotFound", moved: "is skipped" },
  ])("$moved when no message could be moved: $code", async (graphError) => {
    const { client, post } = createPagingClient([{ value: [{ id: "m1" }] }]);
    post.mockRejectedValue(Object.assign(new Error("Graph"), graphError));

    vi.mocked(publishArchive).mockClear();
    const move = archiveThread({
      client,
      threadId: "thread-1",
      ownerEmail: "user@example.com",
      actionSource: "automation",
      logger: createTestLogger(),
    });

    if (graphError.statusCode === 403) {
      await expect(move).rejects.toThrow("Graph");
    } else {
      await expect(move).resolves.toMatchObject({ status: 404 });
    }
    expect(publishArchive).not.toHaveBeenCalled();
  });

  it("propagates a non-404 error when a thread move fails with mixed 404 and 403 errors", async () => {
    const { client, post } = createPagingClient([
      { value: [{ id: "m1" }, { id: "m2" }] },
    ]);
    post
      .mockRejectedValueOnce(
        Object.assign(new Error("Not found"), {
          statusCode: 404,
          code: "ErrorItemNotFound",
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("Access denied"), {
          statusCode: 403,
          code: "ErrorAccessDenied",
        }),
      );

    await expect(
      archiveThread({
        client,
        threadId: "thread-1",
        ownerEmail: "user@example.com",
        actionSource: "automation",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Access denied");
  });

  it("returns 404 when the thread has no messages to move", async () => {
    const { client, post } = createPagingClient([{ value: [] }]);

    await expect(
      archiveThread({
        client,
        threadId: "thread-1",
        ownerEmail: "user@example.com",
        actionSource: "automation",
        logger: createTestLogger(),
      }),
    ).resolves.toMatchObject({ status: 404 });

    expect(post).not.toHaveBeenCalled();
  });

  it("rethrows the filter error when the fallback finds no matching messages", async () => {
    const { client, post } = createPagingClient([
      { error: Object.assign(new Error("Filter failed"), { statusCode: 400 }) },
      { value: [{ id: "other", conversationId: "other-thread" }] },
    ]);

    await expect(
      archiveThread({
        client,
        threadId: "thread-1",
        ownerEmail: "user@example.com",
        actionSource: "automation",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Filter failed");

    expect(post).not.toHaveBeenCalled();
  });

  it("does not mistake a failed folder check for a missing folder", async () => {
    const { client, post } = createPagingClient([
      { error: Object.assign(new Error("Access denied"), { statusCode: 403 }) },
    ]);

    await expect(
      archiveThread({
        client,
        threadId: "thread-1",
        ownerEmail: "user@example.com",
        actionSource: "automation",
        folderId: "custom-id",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Access denied");

    expect(post).not.toHaveBeenCalled();
  });

  it("skips messages already in the destination folder, Sent Items, Drafts, or Deleted Items", async () => {
    mockGetFolderIds.mockResolvedValue({
      inbox: "inbox-id",
      archive: "archive-id",
      sentitems: "sent-id",
      drafts: "drafts-id",
      deleteditems: "deleted-id",
    });
    const { client, postedPaths } = createPagingClient([
      {
        value: [
          { id: "m-inbox", parentFolderId: "inbox-id" },
          { id: "m-already-archived", parentFolderId: "archive-id" },
          { id: "m-sent", parentFolderId: "sent-id" },
          { id: "m-draft", parentFolderId: "drafts-id" },
          { id: "m-deleted", parentFolderId: "deleted-id" },
        ],
      },
    ]);

    const result = await archiveThread({
      client,
      threadId: "thread-1",
      ownerEmail: "user@example.com",
      actionSource: "automation",
      folderId: "archive",
      logger: createTestLogger(),
    });

    expect(result).toEqual({ status: 200 });
    expect(postedPaths).toEqual(["/me/messages/m-inbox/move"]);
  });

  it("succeeds without moving when all thread messages are already in skipped folders", async () => {
    mockGetFolderIds.mockResolvedValue({
      archive: "archive-id",
      sentitems: "sent-id",
    });
    const { client, post } = createPagingClient([
      {
        value: [
          { id: "m-already-archived", parentFolderId: "archive-id" },
          { id: "m-sent", parentFolderId: "sent-id" },
        ],
      },
    ]);

    const result = await archiveThread({
      client,
      threadId: "thread-1",
      ownerEmail: "user@example.com",
      actionSource: "automation",
      folderId: "archive",
      logger: createTestLogger(),
    });

    expect(result).toEqual({ status: 200 });
    expect(post).not.toHaveBeenCalled();
  });

  it("fails when one message succeeds and another fails with a non-404 error", async () => {
    const { client, post } = createPagingClient([
      { value: [{ id: "m1" }, { id: "m2" }] },
    ]);
    post
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        Object.assign(new Error("Service unavailable"), { statusCode: 500 }),
      );

    await expect(
      archiveThread({
        client,
        threadId: "thread-1",
        ownerEmail: "user@example.com",
        actionSource: "automation",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Service unavailable");
  });

  it("skips already-archived, sent, draft, and deleted messages in the fallback path", async () => {
    mockGetFolderIds.mockResolvedValue({
      inbox: "inbox-id",
      archive: "archive-id",
      sentitems: "sent-id",
      drafts: "drafts-id",
      deleteditems: "deleted-id",
    });
    const { client, postedPaths } = createPagingClient([
      { error: Object.assign(new Error("Filter failed"), { statusCode: 400 }) },
      {
        value: [
          {
            id: "m-inbox",
            conversationId: "thread-1",
            parentFolderId: "inbox-id",
          },
          {
            id: "m-archived",
            conversationId: "thread-1",
            parentFolderId: "archive-id",
          },
          {
            id: "m-sent",
            conversationId: "thread-1",
            parentFolderId: "sent-id",
          },
          {
            id: "m-draft",
            conversationId: "thread-1",
            parentFolderId: "drafts-id",
          },
          {
            id: "m-deleted",
            conversationId: "thread-1",
            parentFolderId: "deleted-id",
          },
        ],
      },
    ]);

    const result = await archiveThread({
      client,
      threadId: "thread-1",
      ownerEmail: "user@example.com",
      actionSource: "automation",
      folderId: "archive",
      logger: createTestLogger(),
    });

    expect(result).toEqual({ status: 200 });
    expect(postedPaths).toEqual(["/me/messages/m-inbox/move"]);
  });
});

describe("markReadThread", () => {
  it("marks every message read in a thread that spans more than one page", async () => {
    const { client, patch, patchedPaths } = createPagingClient([
      { value: [{ id: "m1" }], next: SECOND_PAGE_LINK },
      { value: [{ id: "m2" }] },
    ]);

    await markReadThread({
      client,
      threadId: "thread-1",
      read: true,
      logger: createTestLogger(),
    });

    expect(patch).toHaveBeenCalledWith({ isRead: true });
    expect(patchedPaths).toEqual(["/me/messages/m1", "/me/messages/m2"]);
  });
});

describe("labelThread", () => {
  it("labels every message in a thread that spans more than one page", async () => {
    const { client, patchedPaths } = createPagingClient([
      { value: [{ id: "m1" }], next: SECOND_PAGE_LINK },
      { value: [{ id: "m2" }] },
    ]);

    await labelThread({
      client,
      threadId: "thread-1",
      categories: ["Receipts"],
      logger: createTestLogger(),
    });

    expect(patchedPaths).toEqual(["/me/messages/m1", "/me/messages/m2"]);
  });
});

describe("unarchiveThread", () => {
  it.each([
    true,
    false,
  ])("moves every archived message back with a live archive folder lookup: %s", async (liveFolderKnown) => {
    mockGetFolderIds.mockResolvedValue(
      liveFolderKnown ? { archive: "archive-id" } : {},
    );
    const { client, post, filters } = createPagingClient([
      {
        value: [{ id: "m1" }, { id: "m2" }],
        next: "https://graph.microsoft.com/v1.0/me/messages?$skip=100",
      },
      { value: [{ id: "m3" }] },
    ]);

    await unarchiveThread({
      client,
      threadId: "thread-1",
      archiveFolderId: "recorded-archive-id",
      logger: createTestLogger(),
    });

    // Without following @odata.nextLink, m3 would silently stay archived.
    expect(post).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenCalledWith({ destinationId: "inbox" });
    const sourceFolder = liveFolderKnown ? "archive-id" : "recorded-archive-id";
    expect(filters[0]).toContain(`parentFolderId eq '${sourceFolder}'`);
  });

  it("refuses to run when the archive folder cannot be resolved", async () => {
    mockGetFolderIds.mockResolvedValue({});
    const { client, post } = createPagingClient([{ value: [] }]);

    await expect(
      unarchiveThread({
        client,
        threadId: "thread-1",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Archive folder not found");

    expect(post).not.toHaveBeenCalled();
  });
});

describe("untrashThread", () => {
  it("moves every deleted message back, following paged results", async () => {
    mockGetFolderIds.mockResolvedValue({ deleteditems: "deleted-id" });
    const { client, post, filters } = createPagingClient([
      {
        value: [{ id: "m1" }, { id: "m2" }],
        next: "https://graph.microsoft.com/v1.0/me/messages?$skip=100",
      },
      { value: [{ id: "m3" }] },
    ]);

    await untrashThread({
      client,
      threadId: "thread-1",
      logger: createTestLogger(),
    });

    expect(post).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenCalledWith({ destinationId: "inbox" });
    // Scoping to Deleted Items is what keeps the thread's sent messages put.
    expect(filters[0]).toContain("parentFolderId eq 'deleted-id'");
  });

  it("refuses to run when the deleted items folder cannot be resolved", async () => {
    mockGetFolderIds.mockResolvedValue({ archive: "archive-id" });
    const { client, post } = createPagingClient([{ value: [] }]);

    await expect(
      untrashThread({
        client,
        threadId: "thread-1",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Deleted items folder not found");

    expect(post).not.toHaveBeenCalled();
  });
});

describe("updateMessageCategories", () => {
  it("re-reads categories and retries when Graph rejects a concurrent write", async () => {
    let storedCategories = ["Newsletter"];
    const patch = vi
      .fn()
      .mockImplementationOnce(async () => {
        // Another write landed between our read and our PATCH.
        storedCategories = [...storedCategories, "To Reply"];
        throw Object.assign(new Error("change key mismatch"), {
          statusCode: 412,
          code: "ErrorIrresolvableConflict",
        });
      })
      .mockImplementation(async ({ categories }: { categories: string[] }) => {
        storedCategories = categories;
      });
    const client = createCategoryClient(() => storedCategories, patch);

    const changed = await updateMessageCategories({
      client,
      messageId: "message-1",
      update: (categories) => [...categories, "Marketing"],
      logger: createTestLogger(),
    });

    expect(changed).toBe(true);
    expect(patch).toHaveBeenCalledTimes(2);
    expect(storedCategories).toEqual(["Newsletter", "To Reply", "Marketing"]);
    // Each write is conditioned on the version it was computed from.
    expect(client.header.mock.calls).toEqual([
      ["If-Match", 'W/"Newsletter"'],
      ["If-Match", 'W/"Newsletter|To Reply"'],
    ]);
  });

  it("does not write when the categories are unchanged", async () => {
    const patch = vi.fn();
    const client = createCategoryClient(() => ["Newsletter"], patch);

    const changed = await updateMessageCategories({
      client,
      messageId: "message-1",
      update: (categories) => categories.filter((c) => c !== "To Reply"),
      logger: createTestLogger(),
    });

    expect(changed).toBe(false);
    expect(patch).not.toHaveBeenCalled();
  });

  it("retries through a burst of concurrent 412 conflicts with exponential backoff", async () => {
    vi.useFakeTimers();
    try {
      let storedCategories = ["Newsletter"];
      let etagVersion = 0;
      const patch = vi
        .fn()
        .mockImplementation(
          async ({ categories }: { categories: string[] }) => {
            etagVersion += 1;
            if (etagVersion <= 4) {
              throw Object.assign(
                new Error(
                  "The send or update operation could not be performed because the change key passed in the request does not match the current change key for the item.",
                ),
                {
                  statusCode: 412,
                  code: "ErrorIrresolvableConflict",
                },
              );
            }
            storedCategories = categories;
          },
        );
      const client = createCategoryClient(() => storedCategories, patch);

      const promise = updateMessageCategories({
        client,
        messageId: "message-1",
        update: (categories) => [...categories, "Marketing"],
        logger: createTestLogger(),
      });

      await vi.runAllTimersAsync();
      const changed = await promise;

      expect(changed).toBe(true);
      expect(patch).toHaveBeenCalledTimes(5);
      expect(storedCategories).toEqual(["Newsletter", "Marketing"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws after exhausting category conflict retry attempts", async () => {
    vi.useFakeTimers();
    try {
      const conflictError = Object.assign(new Error("change key mismatch"), {
        statusCode: 412,
        code: "ErrorIrresolvableConflict",
      });
      const patch = vi.fn().mockRejectedValue(conflictError);
      const client = createCategoryClient(() => ["Newsletter"], patch);

      const promise = updateMessageCategories({
        client,
        messageId: "message-1",
        update: (categories) => [...categories, "Marketing"],
        logger: createTestLogger(),
      });
      const expectation = expect(promise).rejects.toThrow(
        "change key mismatch",
      );

      await vi.runAllTimersAsync();
      await expectation;
      expect(patch).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry errors other than conflicts", async () => {
    const patch = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("Not found"), { statusCode: 404 }),
      );
    const client = createCategoryClient(() => [], patch);

    await expect(
      updateMessageCategories({
        client,
        messageId: "message-1",
        update: (categories) => [...categories, "Marketing"],
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Not found");
    expect(patch).toHaveBeenCalledTimes(1);
  });
});

describe("markImportantMessage", () => {
  it("retries the importance write when a concurrent write on the message conflicts", async () => {
    vi.useFakeTimers();
    try {
      const patch = vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error("change key mismatch"), {
            statusCode: 412,
            code: "ErrorIrresolvableConflict",
          }),
        )
        .mockResolvedValue({});
      const client = createMockOutlookClient(
        vi.fn().mockReturnValue({ patch }),
      );

      const promise = markImportantMessage({
        client,
        messageId: "message-1",
        important: true,
        logger: createTestLogger(),
      });

      await vi.runAllTimersAsync();
      await promise;

      expect(patch).toHaveBeenCalledTimes(2);
      expect(patch).toHaveBeenLastCalledWith({
        importance: "high",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("markStarredMessage", () => {
  it("retries the flag write when a concurrent write on the message conflicts", async () => {
    const patch = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("change key mismatch"), {
          statusCode: 412,
          code: "ErrorIrresolvableConflict",
        }),
      )
      .mockResolvedValue({});
    const client = createMockOutlookClient(vi.fn().mockReturnValue({ patch }));

    await markStarredMessage({
      client,
      messageId: "message-1",
      logger: createTestLogger(),
    });

    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch).toHaveBeenLastCalledWith({
      flag: { flagStatus: "flagged" },
    });
  });
});

function createCategoryClient(
  getCategories: () => string[],
  patch: ReturnType<typeof vi.fn>,
) {
  const header = vi.fn();
  const api = vi.fn().mockImplementation(() => {
    const builder = {
      select: () => builder,
      header: (name: string, value: string) => {
        header(name, value);
        return builder;
      },
      get: async () => ({
        categories: getCategories(),
        "@odata.etag": `W/"${getCategories().join("|")}"`,
      }),
      patch,
    };
    return builder;
  });
  return Object.assign(createMockOutlookClient(api), { header });
}

function createPagingClient(
  pages: (
    | {
        value: {
          id: string;
          conversationId?: string;
          parentFolderId?: string;
        }[];
        next?: string;
      }
    | { error: Error }
  )[],
) {
  const post = vi.fn().mockResolvedValue(undefined);
  const patch = vi.fn().mockResolvedValue(undefined);
  const postedPaths: string[] = [];
  const patchedPaths: string[] = [];
  const filters: string[] = [];
  let pageIndex = 0;

  const api = vi.fn().mockImplementation((path: string) => {
    if (path.includes("/move")) {
      return {
        post: (body: unknown) => {
          postedPaths.push(path);
          return post(body);
        },
      };
    }
    if (/^\/me\/messages\/[^/?]+$/.test(path)) {
      return {
        patch: (body: unknown) => {
          patchedPaths.push(path);
          return patch(body);
        },
      };
    }

    const builder = {
      filter: (value: string) => {
        filters.push(decodeURIComponent(value));
        return builder;
      },
      select: () => builder,
      top: () => builder,
      get: vi.fn().mockImplementation(() => {
        const page = pages[pageIndex++];
        if ("error" in page) return Promise.reject(page.error);
        return Promise.resolve({
          value: page.value,
          ...(page.next ? { "@odata.nextLink": page.next } : {}),
        });
      }),
    };
    return builder;
  });

  return {
    client: createMockOutlookClient(api),
    api,
    post,
    patch,
    postedPaths,
    patchedPaths,
    filters,
  };
}

function createMockOutlookClient(api: ReturnType<typeof vi.fn>) {
  return {
    getClient: vi.fn().mockReturnValue({ api }),
    invalidateCategoryMapCache: vi.fn(),
  } as unknown as OutlookClient & {
    invalidateCategoryMapCache: ReturnType<typeof vi.fn>;
  };
}
