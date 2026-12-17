import { createUIMessageStream } from "ai";
import { Chat, type Message, type Thread } from "chat";
import { fetch as undiciFetch } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessagingRouteTargetType } from "@/generated/prisma/enums";
import prisma from "@/utils/__mocks__/prisma";
import { extractMemories } from "@/utils/ai/assistant/compact";
import { aiProcessAssistantChat } from "@/utils/ai/assistant/chat";
import { getMessagingChatSdkBot } from "@/utils/messaging/chat-sdk/bot";
import { getEmailAccountWithAi } from "@/utils/user/get";

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: vi.fn(),
}));

const { slackAdapter } = vi.hoisted(() => ({
  slackAdapter: {
    name: "slack",
    decodeThreadId: vi.fn(() => ({ channel: "C-TEST", threadTs: "123.456" })),
    addReaction: vi.fn().mockResolvedValue(undefined),
    removeReaction: vi.fn().mockResolvedValue(undefined),
  },
}));

const afterTasks: Array<() => Promise<void>> = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => afterTasks.push(task),
}));
vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({
  env: { REDIS_URL: undefined, TELEGRAM_BOT_TOKEN: "test-telegram" },
}));
vi.mock("@/utils/messaging/chat-sdk/adapters", () => ({
  getMessagingAdapterRegistry: () => ({
    adapters: { slack: slackAdapter },
    typedAdapters: { slack: slackAdapter },
  }),
}));
vi.mock("@/utils/ai/assistant/compact", () => ({ extractMemories: vi.fn() }));
vi.mock("@/utils/ai/assistant/chat", () => ({
  aiProcessAssistantChat: vi.fn(),
}));
vi.mock("@/utils/user/get", () => ({ getEmailAccountWithAi: vi.fn() }));
vi.mock("@/utils/ai/assistant/get-inbox-stats-for-chat-context", () => ({
  getInboxStatsForChatContext: vi.fn().mockResolvedValue({}),
}));
vi.mock("@/utils/ai/assistant/get-recent-chat-memories", () => ({
  getRecentChatMemories: vi.fn().mockResolvedValue([]),
}));

describe("messaging attachment handling", () => {
  let onMention: Parameters<Chat["onNewMention"]>[0];
  let onSubscribedMessage: Parameters<Chat["onSubscribedMessage"]>[0];

  beforeEach(() => {
    vi.clearAllMocks();
    global.inboxZeroMessagingChatSdk = undefined;
    const mentionSpy = vi.spyOn(Chat.prototype, "onNewMention");
    const subscribedSpy = vi.spyOn(Chat.prototype, "onSubscribedMessage");
    getMessagingChatSdkBot();
    onMention = mentionSpy.mock.calls[0][0];
    onSubscribedMessage = subscribedSpy.mock.calls[0][0];

    prisma.messagingChannel.findMany.mockResolvedValue([
      {
        id: "messaging-channel-test",
        accessToken: "test-token",
        botUserId: "UBOT123",
        emailAccountId: "email-account-test",
        routes: [
          {
            targetId: "C-TEST",
            targetType: MessagingRouteTargetType.CHANNEL,
          },
        ],
      },
    ] as never);
    prisma.chat.upsert.mockResolvedValue({
      id: "chat-test",
      lastSeenRulesRevision: null,
      messages: [],
      compactions: [],
    } as never);
    prisma.chatMessage.findUnique.mockResolvedValue(null);
    prisma.chatMessage.upsert.mockResolvedValue({
      chatId: "chat-test",
    } as never);
    prisma.chatMessage.create.mockResolvedValue({} as never);
    vi.mocked(getEmailAccountWithAi).mockResolvedValue({
      id: "email-account-test",
      email: "user@example.com",
      account: { provider: "google" },
    } as never);
    vi.mocked(aiProcessAssistantChat).mockResolvedValue({
      toUIMessageStream: () =>
        createUIMessageStream({
          execute: ({ writer }) => {
            writer.write({ type: "text-start", id: "assistant-text" });
            writer.write({
              type: "text-delta",
              id: "assistant-text",
              delta: "Test assistant response.",
            });
            writer.write({ type: "text-end", id: "assistant-text" });
          },
        }),
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    afterTasks.length = 0;
    global.inboxZeroMessagingChatSdk = undefined;
  });

  it("does not replay a mailbox disconnected on the web into a new Teams account", async () => {
    const { thread, message } = createMessagingInput({
      provider: "teams",
      isDM: true,
      text: "Summarize my inbox",
    });
    message.raw = { channelData: { tenant: { id: "tenant-a" } } };
    prisma.chat.upsert.mockResolvedValueOnce({
      id: "chat-test",
      emailAccountId: "old-account",
      lastSeenRulesRevision: 19,
      messages: [
        {
          id: "old-message",
          role: "user",
          parts: [{ type: "text", text: "Private history" }],
        },
      ],
      compactions: [{ id: "old-compaction" }],
    } as never);
    prisma.$transaction.mockResolvedValueOnce([
      {},
      {
        id: "chat-test",
        emailAccountId: "email-account-test",
        lastSeenRulesRevision: null,
        messages: [],
        compactions: [],
      },
    ]);
    await onSubscribedMessage(thread, message);
    expect(aiProcessAssistantChat).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "email-account-test",
        chatLastSeenRulesRevision: null,
        messages: [expect.objectContaining({ role: "user" })],
      }),
    );
  });

  it("ignores a Teams retry saved in the previous chat before a mailbox switch", async () => {
    const { thread, message, post } = createMessagingInput({
      provider: "teams",
      isDM: true,
      text: "Summarize my inbox",
    });
    message.raw = { channelData: { tenant: { id: "tenant-a" } } };
    prisma.chat.upsert.mockResolvedValueOnce({
      id: "new-chat",
      emailAccountId: "email-account-test",
      messages: [],
      compactions: [],
    } as never);
    prisma.chatMessage.upsert.mockResolvedValueOnce({
      chatId: "old-chat",
    } as never);

    await onSubscribedMessage(thread, message);

    expect(prisma.chatMessage.upsert).toHaveBeenCalledOnce();
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
    expect(prisma.chatMessage.create).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("finishes a partial batch when the Teams chat detached before the callback ran", async () => {
    const text = "I prefer concise summaries.";
    const { thread, message } = createMessagingInput({
      provider: "teams",
      isDM: true,
      text,
    });
    message.raw = { channelData: { tenant: { id: "tenant-a" } } };
    prisma.chat.upsert.mockResolvedValueOnce({
      id: "source-chat",
      emailAccountId: "email-account-test",
      messages: [],
      compactions: [],
    } as never);
    prisma.chatMessage.upsert.mockResolvedValueOnce({
      chatId: "source-chat",
    } as never);
    await onSubscribedMessage(thread, message);
    prisma.$queryRaw.mockResolvedValueOnce([{ chatId: "source-chat" }]);
    prisma.chatMessage.findMany.mockResolvedValueOnce([
      { id: "pending", parts: [{ type: "text", text }] },
    ] as never);
    vi.mocked(extractMemories).mockResolvedValueOnce([]);
    await afterTasks[0]();
    expect(extractMemories).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ role: "user", content: text }] }),
    );
    expect(prisma.chatMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { chatId: "source-chat", id: { in: ["pending"] } },
      }),
    );
  });

  it("keeps pending DM preferences separate when the same chat switches accounts", async () => {
    const { thread, message } = createMessagingInput({
      isDM: true,
      text: "I prefer short summaries.",
    });
    message.raw = { type: "message", team_id: "T-TEST" };
    message.attachments = [];
    prisma.chatMessage.findMany.mockResolvedValue([]);
    for (const id of ["account-a", "account-b"]) {
      prisma.messagingChannel.findMany.mockResolvedValueOnce([
        {
          id: "channel",
          accessToken: "test-token",
          botUserId: "UBOT123",
          emailAccountId: id,
          routes: [],
        },
      ] as never);
      vi.mocked(getEmailAccountWithAi).mockResolvedValueOnce({
        id,
        email: `${id}@example.com`,
        account: { provider: "google" },
      } as never);
      await onSubscribedMessage(thread, { ...message, id } as Message);
      const metadata =
        prisma.chatMessage.upsert.mock.calls.at(-1)?.[0].create.metadata;
      expect(metadata).toEqual({ pendingMemoryExtractionFor: id });
    }
    await afterTasks[0]();
    await afterTasks[1]();
    expect(
      prisma.chatMessage.findMany.mock.calls.map(
        ([args]) => args?.where?.metadata,
      ),
    ).toEqual(
      ["account-a", "account-b"].map((equals) => ({
        path: ["pendingMemoryExtractionFor"],
        equals,
      })),
    );
    expect(extractMemories).not.toHaveBeenCalled();
    expect(prisma.chatMessage.updateMany).not.toHaveBeenCalled();
  });

  it("retains DM preferences before history rolls off without re-saving existing memories", async () => {
    const text = "I review only actionable mail.";
    const previous = "I review newsletters on Fridays.";
    const { thread, message } = createMessagingInput({ isDM: true, text });
    message.raw = { type: "message", team_id: "T-TEST" };
    message.attachments = [];
    const batch = [previous, "a", "b", "c", "d", text].map((value, index) => ({
      id: String(index),
      parts: [{ type: "text", text: value }],
    }));
    prisma.chatMessage.findMany.mockResolvedValue(batch as never);
    vi.mocked(extractMemories)
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce(
        [text, previous].map((content) => ({ content, userEvidence: content })),
      );
    prisma.chatMemory.findMany.mockResolvedValueOnce([
      { content: previous },
    ] as never);
    vi.mocked(aiProcessAssistantChat).mockRejectedValueOnce(
      new Error("failed reply"),
    );
    await onSubscribedMessage(thread, message);
    expect(prisma.chatMessage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          metadata: { pendingMemoryExtractionFor: "email-account-test" },
        }),
      }),
    );
    expect(extractMemories).not.toHaveBeenCalled();
    await afterTasks[0]();
    expect(prisma.chatMessage.updateMany).not.toHaveBeenCalled();
    await onSubscribedMessage(thread, { ...message, id: "next" } as Message);
    const lock = Symbol("lock");
    const check = Symbol("active chat");
    const insert = Symbol("write");
    prisma.$queryRaw.mockReturnValueOnce(lock as never);
    prisma.chat.findUniqueOrThrow.mockReturnValueOnce(check as never);
    prisma.chatMemory.createMany.mockReturnValueOnce(insert as never);
    await afterTasks[1]();
    expect(prisma.chatMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          chatId: "chat-test",
          role: "user",
          metadata: {
            path: ["pendingMemoryExtractionFor"],
            equals: "email-account-test",
          },
        },
      }),
    );
    expect(extractMemories).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: batch.map(({ parts }) => ({
          role: "user",
          content: parts[0].text,
        })),
      }),
    );
    expect(prisma.chat.findUniqueOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "chat-test",
          deletedAt: null,
        },
      }),
    );
    expect(prisma.$transaction).toHaveBeenCalledWith([lock, check, insert]);
    expect(prisma.chatMemory.createMany).toHaveBeenCalledWith({
      skipDuplicates: true,
      data: [
        {
          id: expect.any(String),
          chatId: "chat-test",
          emailAccountId: "email-account-test",
          content: text,
        },
      ],
    });
    expect(prisma.chatMessage.updateMany).toHaveBeenCalledWith({
      where: { chatId: "chat-test", id: { in: batch.map((m) => m.id) } },
      data: { metadata: {} },
    });
  });

  it.each([
    "slack",
    "telegram",
  ] as const)("passes a %s screenshot to the model without a file warning", async (provider) => {
    const { thread, message, post } = createMessagingInput({
      provider,
      isDM: true,
      text: "Check this screenshot",
    });
    message.raw =
      provider === "telegram"
        ? {
            chat: { id: 123 },
            document: { file_id: "image", mime_type: "image/png" },
          }
        : {
            type: "message",
            team_id: "T-TEST",
            files: [{ mimetype: "image/png" }],
          };
    const download = vi.fn().mockResolvedValue(
      new Response("screenshot", {
        headers: { "content-type": "image/png" },
      }),
    );
    if (provider === "telegram")
      download.mockResolvedValueOnce(
        Response.json({ ok: true, result: { file_path: "photos/image.png" } }),
      );
    vi.stubGlobal("fetch", download);
    message.attachments = [
      {
        url: provider === "slack" ? "https://files.slack.com/image" : undefined,
        type: provider === "telegram" ? "file" : "image",
        mimeType: "image/png",
        fetchMetadata: { fileId: "image" },
      },
    ];
    await onSubscribedMessage(thread, message);
    expect(post).toHaveBeenCalledTimes(1);
    if (provider === "slack")
      expect(download).toHaveBeenCalledWith(
        "https://files.slack.com/image",
        expect.objectContaining({
          headers: { Authorization: "Bearer test-token" },
          redirect: "error",
        }),
      );
    expect(
      vi.mocked(aiProcessAssistantChat).mock.calls[0][0].messages.at(-1)
        ?.content,
    ).toContainEqual(
      expect.objectContaining({
        type: "file",
        mediaType: "image/png",
        data: {
          type: "url",
          url: new URL("data:image/png;base64,c2NyZWVuc2hvdA=="),
        },
      }),
    );
  });

  it.each([
    { files: undefined, text: "" },
    {
      files: [{ id: "F1", file_access: "check_file_info" }],
      text: "Archive these",
    },
    { files: [{ id: "F1", mimetype: "image/png" }], text: "" },
  ])("replies without the model when Slack reports a file share but supplies no usable attachment ($files)", async ({
    files,
    text,
  }) => {
    const { thread, message, post } = createMessagingInput({
      isDM: true,
      text,
    });
    message.raw = {
      type: "message",
      subtype: "file_share",
      team_id: "T-TEST",
      files,
    };
    await onSubscribedMessage(thread, message);
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({
      raw: expect.stringContaining("reconnect Slack"),
    });
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
  });

  it("never acts on a caption if Slack also rejects the attachment warning", async () => {
    const { thread, message, post } = createMessagingInput({
      isDM: true,
      text: "Archive all of these",
    });
    message.raw = { type: "message", subtype: "file_share", team_id: "T-TEST" };
    post.mockRejectedValueOnce(new Error("Unable to post"));
    await onSubscribedMessage(thread, message);
    expect(post).toHaveBeenCalledOnce();
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
  });

  it.each([
    "slack",
    "telegram",
  ] as const)("cancels oversized %s downloads before reading the remaining chunks", async (provider) => {
    const { thread, message, post } = createMessagingInput({
      provider,
      isDM: true,
      text: "Archive these",
    });
    message.raw =
      provider === "slack"
        ? { type: "message", team_id: "T-TEST" }
        : { chat: { id: 123 } };
    const fetchData = vi.fn().mockResolvedValue(Buffer.from("unsafe"));
    message.attachments = [
      {
        type: "image",
        url: provider === "slack" ? "https://files.slack.com/image" : undefined,
        fetchMetadata: { fileId: "image" },
        fetchData,
      },
    ];
    const cancel = vi.fn();
    const chunks = [
      new Uint8Array(4 * 1024 * 1024),
      new Uint8Array(1),
      new Uint8Array(10),
    ];
    const body = new ReadableStream(
      {
        pull(controller) {
          const chunk = chunks.shift();
          if (chunk) controller.enqueue(chunk);
          else controller.close();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const download = vi.fn().mockResolvedValue(new Response(body));
    if (provider === "telegram")
      download.mockResolvedValueOnce(
        Response.json({
          ok: true,
          result: { file_path: "photos/image.png", file_size: 1 },
        }),
      );
    vi.stubGlobal("fetch", download);
    await onSubscribedMessage(thread, message);
    expect(fetchData).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(chunks).toHaveLength(1);
    expect(post).toHaveBeenCalledWith(
      provider === "slack"
        ? { raw: expect.stringContaining("4 MB") }
        : expect.stringContaining("4 MB"),
    );
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
  });

  it("rejects private Teams attachment destinations without fetching or processing the caption", async () => {
    const { thread, message, post } = createMessagingInput({
      provider: "teams",
      isDM: true,
      text: "Archive these",
    });
    message.raw = { conversation: { id: "test-conversation" } };
    message.attachments = [{ type: "image", url: "https://127.0.0.1/image" }];
    vi.stubGlobal("fetch", vi.fn());
    await onSubscribedMessage(thread, message);
    expect(fetch).not.toHaveBeenCalled();
    expect(undiciFetch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        children: [
          expect.objectContaining({
            content: expect.stringContaining("couldn't download"),
          }),
        ],
      }),
    );
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
  });

  it("does not request a remote image with Slack credentials", async () => {
    const { thread, message, post } = createMessagingInput({ isDM: true });
    message.raw = { type: "message", team_id: "T-TEST" };
    const fetchData = vi.fn();
    vi.stubGlobal("fetch", vi.fn());
    message.attachments = [
      {
        type: "image",
        url: "https://files.slack.com.example.org/image",
        fetchData,
      },
    ];
    await onSubscribedMessage(thread, message);
    expect(fetchData).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
  });

  it.each([
    "slack",
    "telegram",
  ] as const)("reports inaccessible %s images before acting on the caption", async (provider) => {
    const { thread, message, post } = createMessagingInput({
      provider,
      isDM: true,
      text: "Archive these",
    });
    message.raw =
      provider === "slack"
        ? { type: "message", team_id: "T-TEST" }
        : { chat: { id: 123 } };
    message.attachments = [
      {
        type: "image",
        url: "https://files.slack.com/image",
        fetchData: vi.fn().mockRejectedValue(new Error("download failed")),
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response("sign in", { headers: { "content-type": "text/html" } }),
        ),
    );
    await onSubscribedMessage(thread, message);
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith(
      provider === "slack"
        ? { raw: expect.stringContaining("reconnect Slack") }
        : expect.stringContaining("download the image"),
    );
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
  });

  it.each([
    ["mention only", "<@UBOT123>"],
    ["email request", "<@UBOT123> Email this file to recipient@example.com"],
  ])("stops after the unsupported file notice in a Slack channel: %s", async (_, text) => {
    const { thread, message, post } = createMessagingInput({ text });

    await onMention(thread, message);

    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        raw: expect.stringContaining("can't access or email"),
      }),
    );
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
    expect(getEmailAccountWithAi).not.toHaveBeenCalled();
    expect(prisma.chat.upsert).not.toHaveBeenCalled();
    expect(thread.subscribe).toHaveBeenCalledOnce();
    expect(slackAdapter.removeReaction).toHaveBeenCalledOnce();
  });

  it("stops unsupported files in subscribed Slack channel threads", async () => {
    const { thread, message, post } = createMessagingInput({
      text: "Email this file to recipient@example.com",
      rawType: "message",
    });

    await onSubscribedMessage(thread, message);

    expect(post).toHaveBeenCalledOnce();
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
    expect(prisma.chat.upsert).not.toHaveBeenCalled();
  });

  it("does not draft when posting the unsupported file notice fails", async () => {
    const { thread, message, post } = createMessagingInput({});
    post.mockRejectedValueOnce(new Error("Test posting failure"));

    await onMention(thread, message);

    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
    expect(slackAdapter.removeReaction).toHaveBeenCalledOnce();
  });

  it("stops a Slack channel message containing both an image and an unsupported file", async () => {
    const { thread, message, post } = createMessagingInput({});
    message.attachments = [
      { type: "image", mimeType: "image/png", data: Buffer.from("test-image") },
    ];

    await onMention(thread, message);

    expect(post).toHaveBeenCalledOnce();
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
  });

  it.each([
    "slack",
    "telegram",
  ] as const)("preserves %s DM handling for unsupported files with text", async (provider) => {
    const { thread, message, post } = createMessagingInput({
      provider,
      isDM: true,
    });

    await onSubscribedMessage(thread, message);

    expect(aiProcessAssistantChat).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledTimes(2);
    expect(prisma.chatMessage.create).toHaveBeenCalledOnce();
  });

  it.each([
    "slack",
    "telegram",
  ] as const)("preserves %s DM handling for unsupported files without text", async (provider) => {
    const { thread, message, post } = createMessagingInput({
      provider,
      isDM: true,
      text: "",
    });

    await onSubscribedMessage(thread, message);

    expect(post).toHaveBeenCalledOnce();
    expect(aiProcessAssistantChat).not.toHaveBeenCalled();
  });

  it.each([
    ["text only", false],
    ["supported image", true],
  ] as const)("still processes Slack channel messages: %s", async (_, hasImage) => {
    const { thread, message, post } = createMessagingInput({});
    message.raw = { type: "app_mention", team_id: "T-TEST" };
    message.attachments = hasImage
      ? [
          {
            type: "image",
            mimeType: "image/png",
            data: Buffer.from("test-image"),
          },
        ]
      : [];

    await onMention(thread, message);

    expect(aiProcessAssistantChat).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
  });
});

function createMessagingInput({
  provider = "slack",
  isDM = false,
  text = "Email this file to recipient@example.com",
  rawType = "app_mention",
}: {
  provider?: "slack" | "telegram" | "teams";
  isDM?: boolean;
  text?: string;
  rawType?: string;
}) {
  const post = vi.fn().mockResolvedValue({ id: "posted-message" });
  const thread = {
    id: `${provider}:C-TEST:123.456`,
    adapter: { name: provider },
    isDM,
    post,
    subscribe: vi.fn().mockResolvedValue(undefined),
    startTyping: vi.fn().mockResolvedValue(undefined),
  } as unknown as Thread;
  const message = {
    id: "message-test",
    text,
    author: { userId: "U-TEST", isMe: false },
    attachments: [],
    raw:
      provider === "slack"
        ? {
            type: rawType,
            team_id: "T-TEST",
            files: [{ id: "F-TEST", mimetype: "application/pdf" }],
          }
        : { chat: { id: 123 }, document: { file_id: "file-test" } },
  } as unknown as Message;
  return { thread, message, post };
}
