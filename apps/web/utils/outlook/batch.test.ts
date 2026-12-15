import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutlookClient } from "@/utils/outlook/client";
import { createTestLogger } from "@/__tests__/helpers";
import {
  getThreadParticipantMessagesInBatches,
  moveMessagesForSenders,
  moveThreadsInBatches,
} from "./batch";

const mockGetFolderIds = vi.fn();
const mockUpdateEmailMessagesForSender = vi.fn();
const mockPublishBulkActionToTinybird = vi.fn();

vi.mock("@/utils/outlook/message", () => ({
  getFolderIds: (...args: Parameters<typeof mockGetFolderIds>) =>
    mockGetFolderIds(...args),
}));

vi.mock("@/utils/email/bulk-action-tracking", () => ({
  updateEmailMessagesForSender: (
    ...args: Parameters<typeof mockUpdateEmailMessagesForSender>
  ) => mockUpdateEmailMessagesForSender(...args),
  publishBulkActionToTinybird: (
    ...args: Parameters<typeof mockPublishBulkActionToTinybird>
  ) => mockPublishBulkActionToTinybird(...args),
}));

describe("getThreadParticipantMessagesInBatches", () => {
  it("preserves successful participants without continuing after throttling", async () => {
    const batchPost = vi.fn().mockResolvedValue({
      responses: [
        { id: "thread-0", status: 429 },
        {
          id: "thread-1",
          status: 200,
          body: {
            value: [{ id: "message-1" }],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next",
          },
        },
      ],
    });
    const result = await getThreadParticipantMessagesInBatches({
      client: createMockOutlookClient({
        listMessages: async () => ({ value: [] }),
        batchPost,
      }),
      threadIds: Array.from(
        { length: 21 },
        (_, index) => `conversation-${index}`,
      ),
      logger: createTestLogger(),
    });
    expect(batchPost).toHaveBeenCalledTimes(1);
    expect(result.get("conversation-1")).toEqual([{ id: "message-1" }]);
    expect(result.has("conversation-0")).toBe(false);
    expect(result.has("conversation-20")).toBe(false);
  });

  it("stops a thread when its continuation repeats", async () => {
    const page = (id: string) => ({
      responses: [
        {
          id: "thread-0",
          status: 200,
          body: {
            value: [{ id }],
            "@odata.nextLink": "/v1.0/me/messages?$skiptoken=next",
          },
        },
      ],
    });
    const batchPost = vi
      .fn()
      .mockResolvedValueOnce(page("first"))
      .mockResolvedValueOnce(page("second"))
      .mockResolvedValue({ responses: [] });
    const result = await getThreadParticipantMessagesInBatches({
      client: createMockOutlookClient({
        listMessages: async () => ({ value: [] }),
        batchPost,
      }),
      threadIds: ["thread-1"],
      logger: createTestLogger(),
    });
    expect(batchPost).toHaveBeenCalledTimes(2);
    expect(result.get("thread-1")).toEqual([{ id: "first" }, { id: "second" }]);
  });

  it("filters by conversation and follows continuation pages", async () => {
    const nextLink =
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next-page";
    const batchPost = vi.fn(
      async (body: {
        requests: Array<{ id: string; url: string; method: string }>;
      }) => {
        const request = body.requests.at(0);
        if (!request) throw new Error("Expected participant batch request");

        if (batchPost.mock.calls.length === 1) {
          const requestUrl = new URL(
            request.url,
            "https://graph.microsoft.com",
          );
          expect(requestUrl.searchParams.get("$filter")).toBe(
            "conversationId eq 'thread-1' and isDraft eq false",
          );

          return {
            responses: [
              {
                id: request.id,
                status: 200,
                body: {
                  value: [{ id: "message-1" }],
                  "@odata.nextLink": nextLink,
                },
              },
            ],
          };
        }

        expect(request.url).toBe("/me/messages?$skiptoken=next-page");
        return {
          responses: [
            {
              id: request.id,
              status: 200,
              body: { value: [{ id: "message-2" }] },
            },
          ],
        };
      },
    );
    const client = createMockOutlookClient({
      listMessages: async () => ({ value: [] }),
      batchPost,
    });

    const result = await getThreadParticipantMessagesInBatches({
      client,
      threadIds: ["thread-1"],
      logger: createTestLogger(),
    });

    expect(batchPost).toHaveBeenCalledTimes(2);
    expect(result.get("thread-1")?.map((message) => message.id)).toEqual([
      "message-1",
      "message-2",
    ]);
  });
});

describe("moveMessagesForSenders", () => {
  beforeEach(() => {
    mockGetFolderIds.mockReset();
    mockUpdateEmailMessagesForSender.mockReset();
    mockPublishBulkActionToTinybird.mockReset();
  });

  it("tracks successful Outlook message moves before surfacing a partial batch failure", async () => {
    mockGetFolderIds.mockResolvedValue({
      inbox: "inbox-folder-id",
    });

    const client = createMockOutlookClient({
      listMessages: async () => ({
        value: [
          { id: "message-1", conversationId: "thread-1" },
          { id: "message-2", conversationId: "thread-2" },
        ],
      }),
      batchPost: async () => ({
        responses: [
          { id: "archive-0", status: 201, body: {} },
          {
            id: "archive-1",
            status: 429,
            body: { error: { message: "Rate limited" } },
          },
        ],
      }),
    });

    await expect(
      moveMessagesForSenders({
        client,
        senders: ["sender@example.com"],
        destinationId: "archive",
        action: "archive",
        ownerEmail: "owner@example.com",
        emailAccountId: "account-1",
        continueOnError: false,
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Graph batch returned one or more error responses.");

    expect(mockUpdateEmailMessagesForSender).toHaveBeenCalledWith({
      sender: "sender@example.com",
      messageIds: ["message-1"],
      emailAccountId: "account-1",
      action: "archive",
    });
    expect(mockPublishBulkActionToTinybird).toHaveBeenCalledWith({
      threadIds: ["thread-1"],
      action: "archive",
      ownerEmail: "owner@example.com",
    });
  });

  it("moves Outlook messages in small batches to avoid mailbox concurrency throttling", async () => {
    const messages = Array.from({ length: 9 }, (_, index) => ({
      id: `message-${index + 1}`,
      conversationId: `thread-${index + 1}`,
    }));
    const batchPost = vi.fn(
      async (body: {
        requests: Array<{ id: string; url: string; method: string }>;
      }) => ({
        responses: body.requests.map((request) => ({
          id: request.id,
          status: 201,
          body: {},
        })),
      }),
    );
    const client = createMockOutlookClient({
      listMessages: async () => ({
        value: messages,
      }),
      batchPost,
    });

    const movedCount = await moveMessagesForSenders({
      client,
      senders: ["sender@example.com"],
      destinationId: "deleteditems",
      action: "trash",
      ownerEmail: "owner@example.com",
      emailAccountId: "account-1",
      logger: createTestLogger(),
    });

    expect(movedCount).toBe(9);
    expect(batchPost).toHaveBeenCalledTimes(3);
    expect(batchPost.mock.calls.map(([body]) => body.requests.length)).toEqual([
      4, 4, 1,
    ]);
    expect(mockUpdateEmailMessagesForSender).toHaveBeenCalledWith({
      sender: "sender@example.com",
      messageIds: messages.map((message) => message.id),
      emailAccountId: "account-1",
      action: "trash",
    });
  });
});

describe("moveMessagesForSenders with offset paging", () => {
  beforeEach(() => {
    mockGetFolderIds.mockReset();
    mockUpdateEmailMessagesForSender.mockReset();
    mockPublishBulkActionToTinybird.mockReset();
  });

  it.each([
    true,
    false,
  ])("discards a stalled listing with continueOnError=%s", async (continueOnError) => {
    mockGetFolderIds.mockResolvedValue({ inbox: "inbox-folder-id" });
    const listMessages = vi
      .fn()
      .mockResolvedValueOnce({
        value: [{ id: "m1", conversationId: "thread" }],
        "@odata.nextLink": "/v1.0/me/messages?$skip=40",
      })
      .mockResolvedValueOnce({
        value: [],
        "@odata.nextLink": "/v1.0/me/messages?$skip=20",
      })
      .mockResolvedValue({ value: [{ id: "m2", conversationId: "thread2" }] });
    const batchPost = vi.fn().mockResolvedValue({
      responses: [{ id: "archive-0", status: 201, body: {} }],
    });
    const result = moveMessagesForSenders({
      client: createMockOutlookClient({ listMessages, batchPost }),
      senders: ["stalled@example.com", "next@example.com"],
      destinationId: "archive",
      action: "archive",
      ownerEmail: "owner@example.com",
      emailAccountId: "account-1",
      continueOnError,
      logger: createTestLogger(),
    });
    if (!continueOnError) {
      await expect(result).rejects.toThrow("pagination");
      expect(listMessages).toHaveBeenCalledTimes(2);
      expect(batchPost).not.toHaveBeenCalled();
      return;
    }
    await expect(result).resolves.toBe(1);
    expect(batchPost).toHaveBeenCalledTimes(1);
    expect(mockUpdateEmailMessagesForSender).toHaveBeenCalledTimes(1);
    expect(mockUpdateEmailMessagesForSender).toHaveBeenCalledWith(
      expect.objectContaining({
        sender: "next@example.com",
        messageIds: ["m2"],
      }),
    );
  });

  it("archives every message from a sender even though archiving shrinks the paged inbox", async () => {
    mockGetFolderIds.mockResolvedValue({ inbox: "inbox-folder-id" });
    const { client, inbox } = createOffsetPagedInbox(250);

    const movedCount = await moveMessagesForSenders({
      client,
      senders: ["sender@example.com"],
      destinationId: "archive",
      action: "archive",
      ownerEmail: "owner@example.com",
      emailAccountId: "account-1",
      logger: createTestLogger(),
    });

    expect(inbox).toHaveLength(0);
    expect(movedCount).toBe(250);
  });

  it("moves nothing and surfaces the error when listing fails and errors should stop the job", async () => {
    mockGetFolderIds.mockResolvedValue({ inbox: "inbox-folder-id" });
    const batchPost = vi.fn();
    const client = createMockOutlookClient({
      listMessages: async () => {
        throw new Error("Graph unavailable");
      },
      batchPost,
    });

    await expect(
      moveMessagesForSenders({
        client,
        senders: ["sender@example.com"],
        destinationId: "archive",
        action: "archive",
        ownerEmail: "owner@example.com",
        emailAccountId: "account-1",
        continueOnError: false,
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Graph unavailable");

    expect(batchPost).not.toHaveBeenCalled();
    expect(mockUpdateEmailMessagesForSender).not.toHaveBeenCalled();
  });
});

describe("moveThreadsInBatches", () => {
  beforeEach(() => {
    mockPublishBulkActionToTinybird.mockReset();
  });

  it("returns thread-level results from Outlook batch responses", async () => {
    const client = createMockOutlookClient({
      listMessages: async () => ({ value: [] }),
      batchPost: async () => ({
        responses: [
          { id: "archive-0", status: 201, body: {} },
          {
            id: "archive-1",
            status: 429,
            body: { error: { message: "Rate limited" } },
          },
        ],
      }),
    });

    const result = await moveThreadsInBatches({
      client,
      threads: [
        { threadId: "thread-1", messageIds: ["message-1"] },
        { threadId: "thread-2", messageIds: ["message-2"] },
      ],
      destinationId: "archive",
      ownerEmail: "owner@example.com",
      logger: createTestLogger(),
    });

    expect(result).toEqual({
      succeededThreadIds: ["thread-1"],
      failedThreadIds: ["thread-2"],
    });
    expect(mockPublishBulkActionToTinybird).toHaveBeenCalledWith({
      threadIds: ["thread-1"],
      action: "archive",
      ownerEmail: "owner@example.com",
    });
  });

  it("stops sending Outlook batches after a rate-limit response", async () => {
    const batchPost = vi.fn(
      async (body: {
        requests: Array<{ id: string; url: string; method: string }>;
      }) => ({
        responses: body.requests.map((request) => ({
          id: request.id,
          status: 429,
          body: { error: { message: "Rate limited" } },
        })),
      }),
    );
    const client = createMockOutlookClient({
      listMessages: async () => ({ value: [] }),
      batchPost,
    });
    const threads = Array.from({ length: 5 }, (_, index) => ({
      threadId: `thread-${index + 1}`,
      messageIds: [`message-${index + 1}`],
    }));

    const result = await moveThreadsInBatches({
      client,
      threads,
      destinationId: "archive",
      ownerEmail: "owner@example.com",
      logger: createTestLogger(),
    });

    expect(batchPost).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      succeededThreadIds: [],
      failedThreadIds: threads.map((thread) => thread.threadId),
    });
  });
});

function createMockOutlookClient({
  listMessages,
  batchPost,
}: {
  listMessages: () => Promise<{
    value: Array<{ id?: string | null; conversationId?: string | null }>;
    "@odata.nextLink"?: string;
  }>;
  batchPost: (body: unknown) => Promise<{
    responses: Array<{ id: string; status: number; body?: unknown }>;
  }>;
}): OutlookClient {
  const api = vi.fn((path: string) => {
    if (path.startsWith("https://graph.microsoft.com/v1.0/me/messages?"))
      return { get: listMessages };
    if (path === "/me/messages") {
      return {
        filter: () => ({
          top: () => ({
            select: () => ({
              get: listMessages,
            }),
          }),
        }),
      };
    }

    if (path === "/$batch") {
      return {
        post: batchPost,
      };
    }

    throw new Error(`Unexpected API path: ${path}`);
  });

  return {
    getClient: vi.fn(() => ({ api })),
  } as unknown as OutlookClient;
}

// Graph pages /me/messages with an offset ($skip) nextLink, and an archive
// move takes the message out of the inbox-filtered result set, like Graph.
function createOffsetPagedInbox(messageCount: number) {
  const pageSize = 100;
  const inbox = Array.from({ length: messageCount }, (_, index) => ({
    id: `message-${index}`,
    conversationId: `thread-${index}`,
  }));

  const listPage = (skip: number) => ({
    value: inbox.slice(skip, skip + pageSize),
    ...(skip + pageSize < inbox.length
      ? {
          "@odata.nextLink": `https://graph.microsoft.com/v1.0/me/messages?$skip=${skip + pageSize}`,
        }
      : {}),
  });

  const api = vi.fn((path: string) => {
    if (path === "/me/messages") {
      return {
        filter: () => ({
          top: () => ({ select: () => ({ get: async () => listPage(0) }) }),
        }),
      };
    }

    if (path === "/$batch") {
      return {
        post: async (body: {
          requests: Array<{ id: string; url: string }>;
        }) => ({
          responses: body.requests.map((request) => {
            const messageId = request.url.split("/")[3];
            const index = inbox.findIndex((m) => m.id === messageId);
            if (index !== -1) inbox.splice(index, 1);
            return { id: request.id, status: 201, body: {} };
          }),
        }),
      };
    }

    const skip = Number(new URL(path).searchParams.get("$skip"));
    return { get: async () => listPage(skip) };
  });

  return {
    client: { getClient: vi.fn(() => ({ api })) } as unknown as OutlookClient,
    inbox,
  };
}
