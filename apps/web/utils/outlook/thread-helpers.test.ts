import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import type { OutlookClient } from "@/utils/outlook/client";
import { extractErrorInfo } from "@/utils/outlook/retry";
import {
  listThreadMessages,
  OutlookThreadPaginationError,
  processThreadMessagesFallback,
  runThreadMessageMutation,
} from "./thread-helpers";

vi.mock("@/utils/outlook/retry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/outlook/retry")>()),
  withMicrosoftGraphRetry: <T>(operation: () => Promise<T>) => operation(),
}));

describe("listThreadMessages", () => {
  const cursors = ["$skip=10", "$skip=20", "$skiptoken=a", "$skiptoken=b"];
  const sequences = cursors.flatMap((first) =>
    cursors.flatMap((second) =>
      cursors.map((third) => ({ sequence: [first, second, third] })),
    ),
  );
  it.each(sequences)("fetches only the advancing prefix of $sequence", async ({
    sequence,
  }) => {
    const stopped = sequence.findIndex(
      (cursor, i) =>
        sequence.indexOf(cursor) < i ||
        (sequence.slice(0, i).includes("$skip=20") && cursor === "$skip=10"),
    );
    const { client, get } = createListClient([
      ...sequence.map((cursor, i) => ({
        value: i === 1 ? [] : [{ id: String(i) }],
        "@odata.nextLink": `${i === 1 ? "" : "https://graph.microsoft.com"}/v1.0/me/messages?${cursor}&$top=${i + 1}`,
      })),
      { value: [{ id: "last" }] },
    ]);
    const result = listThreadMessages({
      client,
      threadId: "t",
      select: "id",
      logger: createTestLogger(),
    });
    if (stopped < 0)
      await expect(result).resolves.toEqual([
        { id: "0" },
        { id: "2" },
        { id: "last" },
      ]);
    else
      await expect(result).rejects.toBeInstanceOf(OutlookThreadPaginationError);
    expect(get).toHaveBeenCalledTimes(stopped < 0 ? 4 : stopped + 1);
  });

  it("lists every page of a conversation within the requested folder", async () => {
    const { client, get, filters } = createListClient([
      {
        value: [{ id: "m1" }, { id: "m2" }],
        "@odata.nextLink":
          "https://graph.microsoft.com/v1.0/me/messages?$skip=100",
      },
      { value: [{ id: "m2" }, { id: "m3" }] },
    ]);

    const messages = await listThreadMessages({
      client,
      threadId: "conv'1",
      select: "id",
      folderId: "inbox-id",
      logger: createTestLogger(),
    });

    expect(messages.map((message) => message.id)).toEqual(["m1", "m2", "m3"]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(filters).toEqual([
      encodeURIComponent(
        "conversationId eq 'conv''1' and parentFolderId eq 'inbox-id'",
      ),
    ]);
  });

  it("refuses to follow a next page link outside Microsoft Graph", async () => {
    const { client, get } = createListClient([
      {
        value: [{ id: "m1" }],
        "@odata.nextLink": "https://attacker.example/me/messages?$skip=100",
      },
    ]);

    await expect(
      listThreadMessages({
        client,
        threadId: "conv1",
        select: "id",
        logger: createTestLogger(),
      }),
    ).rejects.toBeInstanceOf(OutlookThreadPaginationError);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("keeps a later page's Graph throttling status visible to rate-limit handling", async () => {
    const throttled = Object.assign(new Error("Too many requests"), {
      statusCode: 429,
      code: "TooManyRequests",
    });
    const { client, get } = createListClient([
      {
        value: [{ id: "m1" }],
        "@odata.nextLink":
          "https://graph.microsoft.com/v1.0/me/messages?$skip=100",
      },
    ]);
    get.mockRejectedValueOnce(throttled);

    const error = await listThreadMessages({
      client,
      threadId: "conv1",
      select: "id",
      logger: createTestLogger(),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OutlookThreadPaginationError);
    expect(extractErrorInfo(error)).toMatchObject({
      status: 429,
      code: "TooManyRequests",
    });
  });
});

describe("runThreadMessageMutation", () => {
  it("limits concurrent thread mutations", async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    await runThreadMessageMutation({
      messageIds: ["msg1", "msg2", "msg3", "msg4"],
      threadId: "conv1",
      logger: createTestLogger(),
      failureMessage: "Failed to mutate message",
      messageHandler: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
      },
    });

    expect(maxInFlight).toBeLessThanOrEqual(3);
  });

  it("continues and tolerates 404 item-not-found errors when continueOnError is enabled", async () => {
    const notFound = Object.assign(new Error("Not found"), {
      statusCode: 404,
      code: "ErrorItemNotFound",
    });
    const messageHandler = vi.fn(async (messageId: string) => {
      if (messageId === "msg2") throw notFound;
    });

    await expect(
      runThreadMessageMutation({
        messageIds: ["msg1", "msg2"],
        threadId: "conv1",
        logger: createTestLogger(),
        failureMessage: "Failed to mutate message",
        continueOnError: true,
        throwIfAllFail: true,
        messageHandler,
      }),
    ).resolves.toBeUndefined();

    expect(messageHandler).toHaveBeenCalledTimes(2);
  });

  it("throws after processing all messages when a non-404 error occurs with continueOnError enabled", async () => {
    const serverError = Object.assign(new Error("Internal server error"), {
      statusCode: 500,
    });
    const messageHandler = vi.fn(async (messageId: string) => {
      if (messageId === "msg1") throw serverError;
    });

    await expect(
      runThreadMessageMutation({
        messageIds: ["msg1", "msg2"],
        threadId: "conv1",
        logger: createTestLogger(),
        failureMessage: "Failed to mutate message",
        continueOnError: true,
        throwIfAllFail: true,
        messageHandler,
      }),
    ).rejects.toBe(serverError);

    expect(messageHandler).toHaveBeenCalledTimes(2);
  });

  it("throws the provider error when every attempted mutation fails", async () => {
    const messageHandler = vi.fn().mockRejectedValue("move failed");

    await expect(
      runThreadMessageMutation({
        messageIds: ["msg1", "msg2"],
        threadId: "conv1",
        logger: createTestLogger(),
        failureMessage: "Failed to mutate message",
        continueOnError: true,
        throwIfAllFail: true,
        messageHandler,
      }),
    ).rejects.toEqual(new Error("move failed"));

    expect(messageHandler).toHaveBeenCalledTimes(2);
  });

  it("prefers a non-not-found error when every mutation fails with mixed errors", async () => {
    const notFound = Object.assign(new Error("Not found"), {
      statusCode: 404,
      code: "ErrorItemNotFound",
    });
    const accessDenied = Object.assign(new Error("Access denied"), {
      statusCode: 403,
      code: "ErrorAccessDenied",
    });
    const messageHandler = vi
      .fn()
      .mockRejectedValueOnce(notFound)
      .mockRejectedValueOnce(accessDenied);

    await expect(
      runThreadMessageMutation({
        messageIds: ["msg1", "msg2"],
        threadId: "conv1",
        logger: createTestLogger(),
        failureMessage: "Failed to mutate message",
        continueOnError: true,
        throwIfAllFail: true,
        messageHandler,
      }),
    ).rejects.toBe(accessDenied);
  });

  it("preserves status and code when wrapping a plain-object rejection", async () => {
    const messageHandler = vi.fn().mockRejectedValue({
      statusCode: 404,
      code: "ErrorItemNotFound",
    });

    await expect(
      runThreadMessageMutation({
        messageIds: ["msg1"],
        threadId: "conv1",
        logger: createTestLogger(),
        failureMessage: "Failed to mutate message",
        continueOnError: true,
        throwIfAllFail: true,
        messageHandler,
      }),
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "ErrorItemNotFound",
    });
  });
});

describe("processThreadMessagesFallback", () => {
  it("calls handler for each message matching the conversationId", async () => {
    const client = mockClient([
      { id: "msg1", conversationId: "conv1" },
      { id: "msg2", conversationId: "conv1" },
      { id: "msg3", conversationId: "other" },
    ]);
    const handler = vi.fn().mockResolvedValue(null);

    await processThreadMessagesFallback({
      client: client as any,
      threadId: "conv1",
      logger: createTestLogger(),
      messageHandler: handler,
      noMessagesMessage: "No messages",
    });

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledWith("msg1");
    expect(handler).toHaveBeenCalledWith("msg2");
    expect(client.top).toHaveBeenCalledWith(100);
  });

  it("does not call handler when no messages match the conversationId", async () => {
    const client = mockClient([{ id: "msg1", conversationId: "other" }]);
    const handler = vi.fn();

    const matched = await processThreadMessagesFallback({
      client: client as any,
      threadId: "conv1",
      logger: createTestLogger(),
      messageHandler: handler,
      noMessagesMessage: "No messages found",
    });

    expect(matched).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it("continues after 404 rejected message handlers", async () => {
    const client = mockClient([
      { id: "msg1", conversationId: "conv1" },
      { id: "msg2", conversationId: "conv1" },
    ]);
    const notFound = Object.assign(new Error("Not found"), {
      statusCode: 404,
      code: "ErrorItemNotFound",
    });
    const handler = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(notFound);

    await processThreadMessagesFallback({
      client: client as any,
      threadId: "conv1",
      logger: createTestLogger(),
      messageHandler: handler,
      noMessagesMessage: "No messages",
    });

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("throws after processing fallback messages when a non-404 error occurs", async () => {
    const client = mockClient([
      { id: "msg1", conversationId: "conv1" },
      { id: "msg2", conversationId: "conv1" },
    ]);
    const error = Object.assign(new Error("Throttled"), { statusCode: 429 });
    const handler = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(null);

    await expect(
      processThreadMessagesFallback({
        client: client as any,
        threadId: "conv1",
        logger: createTestLogger(),
        messageHandler: handler,
        noMessagesMessage: "No messages",
      }),
    ).rejects.toBe(error);

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("uses bounded concurrency for fallback message processing", async () => {
    const client = mockClient([
      { id: "msg1", conversationId: "conv1" },
      { id: "msg2", conversationId: "conv1" },
      { id: "msg3", conversationId: "conv1" },
      { id: "msg4", conversationId: "conv1" },
    ]);
    const logger = createTestLogger();
    let inFlight = 0;
    let maxInFlight = 0;
    const handler = vi.fn().mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    });

    await processThreadMessagesFallback({
      client: client as any,
      threadId: "conv1",
      logger,
      messageHandler: handler,
      noMessagesMessage: "No messages",
    });

    expect(handler).toHaveBeenCalledTimes(4);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });
});

function mockClient(messages: { id: string; conversationId: string }[]) {
  const get = vi.fn().mockResolvedValue({ value: messages });
  const top = vi.fn().mockReturnValue({ get });
  return {
    getClient: () => ({
      api: () => ({
        select: () => ({ top }),
      }),
    }),
    get,
    top,
  };
}

function createListClient(
  pages: { value: { id: string }[]; "@odata.nextLink"?: string }[],
) {
  const filters: string[] = [];
  const get = vi.fn();
  for (const page of pages) get.mockResolvedValueOnce(page);
  const builder = {
    filter: (value: string) => {
      filters.push(value);
      return builder;
    },
    select: () => builder,
    top: () => builder,
    get,
  };
  const client = {
    getClient: () => ({ api: () => builder }),
  } as unknown as OutlookClient;
  return { client, get, filters };
}
