import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { getChatMemoryId } from "@/utils/ai/assistant/save-chat-memory";
import { createEmailProvider } from "@/utils/email/provider";
import {
  confirmAssistantEmailAction,
  confirmAssistantSaveMemory,
} from "@/utils/actions/assistant-chat";
import {
  confirmAssistantEmailActionForAccount,
  confirmAssistantSaveMemoryForAccount,
} from "@/utils/actions/assistant-chat-confirmation";
import { createTestLogger } from "@/__tests__/helpers";

vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "u1", email: "owner@example.com" } })),
}));

describe("confirmAssistantEmailAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["send_email", buildPendingSendPart],
    ["reply_email", buildPendingReplyPart],
    ["forward_email", buildPendingForwardPart],
  ] as const)("rejects %s prepared under another mailbox before creating a provider", async (actionType, buildPart) => {
    const part = buildPart();
    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date(),
      parts: [
        {
          ...part,
          output: { ...part.output, emailAccountId: "original-mailbox" },
        },
      ],
    } as never);
    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      confirmAssistantEmailActionForAccount({
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: part.toolCallId,
        actionType,
        emailAccountId: "switched-mailbox",
        provider: "microsoft",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Prepare the draft again");
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(prisma.chatMessage.updateMany).not.toHaveBeenCalled();
  });

  it("rejects old drafts without a mailbox binding before creating a provider", async () => {
    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date(),
      parts: [
        {
          ...buildPendingSendPart(),
          output: {
            ...buildPendingSendPart().output,
            emailAccountId: undefined,
          },
        },
      ],
    } as never);
    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      confirmAssistantEmailActionForAccount({
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
        emailAccountId: "ea_1",
        provider: "microsoft",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Prepare the draft again");
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("sends a pending prepared email and persists confirmed output", async () => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "google" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingSendPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thr-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(sendEmailWithHtml).toHaveBeenCalledWith({
      to: "recipient@example.com",
      cc: undefined,
      bcc: undefined,
      subject: "Hello",
      messageHtml: "<p>Hi there</p>",
      from: "Owner <owner@example.com>",
    });
    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(result?.data?.confirmationResult).toMatchObject({
      actionType: "send_email",
      messageId: "msg-1",
      threadId: "thr-1",
      to: "recipient@example.com",
      subject: "Hello",
    });

    const processingParts = (
      prisma.chatMessage.updateMany.mock.calls[0][0] as any
    ).data.parts as any[];
    expect(processingParts[0].output.confirmationState).toBe("processing");

    const updatedParts = (prisma.chatMessage.updateMany.mock.calls[1][0] as any)
      .data.parts as any[];
    expect(updatedParts[0].output.confirmationState).toBe("confirmed");
    expect(updatedParts[0].output.confirmationResult.actionType).toBe(
      "send_email",
    );
  });

  it.each([
    false,
    true,
  ])("persists the resolved sent Outlook link without failing confirmation on lookup errors: %s", async (lookupFails) => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "microsoft" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingSendPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "",
      threadId: "thr-1",
    });
    const getSentMessageIds = vi.fn().mockResolvedValue({
      messages: [{ id: "msg-from-sent", threadId: "thr-1" }],
    });
    const getMessage = lookupFails
      ? vi.fn().mockRejectedValue(new Error("message lookup failed"))
      : vi.fn().mockResolvedValue({
          externalUrl: "https://outlook.office.com/owa/?ItemID=sent-1",
        });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
      getSentMessageIds,
      getMessage,
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(getSentMessageIds).toHaveBeenCalledTimes(1);
    expect(getMessage).toHaveBeenCalledWith("msg-from-sent");
    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
    expect(result?.data?.confirmationState).toBe("confirmed");
    if (!lookupFails) {
      expect(result?.data?.confirmationResult?.externalUrl).toBe(
        "https://outlook.office.com/owa/?ItemID=sent-1",
      );
      const updatedParts = (
        prisma.chatMessage.updateMany.mock.calls[1][0] as any
      ).data.parts;
      expect(updatedParts[0].output.confirmationResult.externalUrl).toBe(
        "https://outlook.office.com/owa/?ItemID=sent-1",
      );
    }
    expect(result?.data?.confirmationResult).toMatchObject({
      actionType: "send_email",
      messageId: "msg-from-sent",
      threadId: "thr-1",
    });
  });

  it("persists confirmation when the sent Outlook link lookup never resolves", async () => {
    vi.useFakeTimers();
    prisma.emailAccount.findUnique.mockResolvedValue({
      name: "Demo Owner",
      email: "owner@example.com",
    } as never);
    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date(),
      parts: [buildPendingSendPart()],
    } as never);
    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 });

    let startLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      startLookup = resolve;
    });
    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "sent-message-1",
      threadId: "thread-1",
    });
    const getMessage = vi.fn().mockImplementation(() => {
      startLookup();
      return new Promise(() => {});
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
      getMessage,
    } as never);

    const confirmation = confirmAssistantEmailActionForAccount({
      chatId: "chat-1",
      chatMessageId: "chat-message-1",
      toolCallId: "tool-1",
      actionType: "send_email",
      emailAccountId: "ea_1",
      provider: "microsoft",
      logger: createTestLogger(),
    });
    await lookupStarted;
    await vi.advanceTimersByTimeAsync(5000);

    expect(prisma.chatMessage.updateMany).toHaveBeenCalledTimes(2);
    const updatedParts = prisma.chatMessage.updateMany.mock.calls[1][0].data
      .parts as any[];
    expect(updatedParts[0].output.confirmationState).toBe("confirmed");
    expect(updatedParts[0].output.confirmationResult.messageId).toBe(
      "sent-message-1",
    );
    expect(
      updatedParts[0].output.confirmationResult.externalUrl,
    ).toBeUndefined();
    await expect(confirmation).resolves.toMatchObject({
      success: true,
      confirmationState: "confirmed",
    });
    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the sent message id unset when sent mail lookup is ambiguous", async () => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "microsoft" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingSendPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml: vi.fn().mockResolvedValue({
        messageId: "",
        threadId: "thr-1",
      }),
      getSentMessageIds: vi.fn().mockResolvedValue({
        messages: [
          { id: "msg-1", threadId: "thr-1" },
          { id: "msg-2", threadId: "thr-1" },
        ],
      }),
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(result?.data?.confirmationResult).toMatchObject({
      actionType: "send_email",
      messageId: null,
      threadId: "thr-1",
    });
  });

  it("retries sent mail lookup after transient errors and uses a relaxed time window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-23T00:00:00.000Z"));

    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "microsoft" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingSendPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const getSentMessageIds = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValueOnce({
        messages: [{ id: "msg-from-sent", threadId: "thr-1" }],
      });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml: vi.fn().mockResolvedValue({
        messageId: "",
        threadId: "thr-1",
      }),
      getSentMessageIds,
    } as any);

    const resultPromise = confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    await vi.runAllTimersAsync();

    const result = await resultPromise;

    expect(getSentMessageIds).toHaveBeenCalledTimes(2);
    expect(getSentMessageIds).toHaveBeenNthCalledWith(1, {
      maxResults: 20,
      after: new Date("2026-02-22T23:59:00.000Z"),
      before: new Date("2026-02-23T00:00:00.000Z"),
    });
    expect(result?.data?.confirmationResult).toMatchObject({
      actionType: "send_email",
      messageId: "msg-from-sent",
      threadId: "thr-1",
    });
  });

  it.each([
    "google",
    "microsoft",
  ])("sends a pending prepared reply and persists confirmed output for %s", async (provider) => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingReplyPart("Thanks! Reach me at <owner@example.com>")],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sourceMessage = {
      id: "source-message-1",
      threadId: "thread-1",
      headers: {
        from: "sender@example.com",
        "reply-to": "reply-to@example.com",
        subject: "Original subject",
      },
      subject: "Original subject",
    };
    const replyToEmail = vi.fn().mockResolvedValue(undefined);
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessage: vi
        .fn()
        .mockImplementation(async (messageId) =>
          messageId === "source-message-1"
            ? sourceMessage
            : { externalUrl: "https://outlook.office.com/owa/?ItemID=sent-1" },
        ),
      replyToEmail,
      getSentMessageIds: vi.fn().mockResolvedValue({
        messages: [{ id: "reply-message-2", threadId: "thread-1" }],
      }),
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "reply_email",
      } as any,
    );

    expect(replyToEmail).toHaveBeenCalledWith(
      sourceMessage,
      "Thanks! Reach me at &lt;owner@example.com&gt;",
      { from: "Owner <owner@example.com>" },
    );
    if (provider === "microsoft") {
      expect(result?.data?.confirmationResult?.externalUrl).toBe(
        "https://outlook.office.com/owa/?ItemID=sent-1",
      );
    }
    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(result?.data?.confirmationResult).toMatchObject({
      actionType: "reply_email",
      messageId: "reply-message-2",
      threadId: "thread-1",
      to: "reply-to@example.com",
      subject: "Original subject",
    });
  });

  it("reports From in confirmationResult when Reply-To is whitespace-only", async () => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "google" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingReplyPart("Thanks!")],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sourceMessage = {
      id: "source-message-1",
      threadId: "thread-1",
      headers: {
        from: "sender@example.com",
        "reply-to": "   ",
        subject: "Original subject",
      },
      subject: "Original subject",
    };
    const replyToEmail = vi.fn().mockResolvedValue(undefined);
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessage: vi.fn().mockResolvedValue(sourceMessage),
      replyToEmail,
      getSentMessageIds: vi.fn().mockResolvedValue({
        messages: [{ id: "reply-message-2", threadId: "thread-1" }],
      }),
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "reply_email",
      } as any,
    );

    expect(replyToEmail).toHaveBeenCalledTimes(1);
    expect(result?.data?.confirmationResult).toMatchObject({
      to: "sender@example.com",
    });
  });

  it.each([
    "google",
    "microsoft",
  ])("sends a pending prepared forward and persists confirmed output for %s", async (provider) => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingForwardPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sourceMessage = {
      id: "source-message-1",
      threadId: "thread-1",
      headers: {
        from: "sender@example.com",
        subject: "Original subject",
      },
      subject: "Original subject",
    };
    const forwardEmail = vi.fn().mockResolvedValue(undefined);
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessage: vi
        .fn()
        .mockImplementation(async (messageId) =>
          messageId === "source-message-1"
            ? sourceMessage
            : { externalUrl: "https://outlook.office.com/owa/?ItemID=sent-1" },
        ),
      forwardEmail,
      getSentMessageIds: vi.fn().mockResolvedValue({
        messages: [{ id: "forward-message-2", threadId: "thread-1" }],
      }),
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "forward_email",
      } as any,
    );

    expect(forwardEmail).toHaveBeenCalledWith(sourceMessage, {
      to: "recipient@example.com",
      cc: undefined,
      bcc: undefined,
      content: "FYI",
      from: "Owner <owner@example.com>",
    });
    if (provider === "microsoft") {
      expect(result?.data?.confirmationResult?.externalUrl).toBe(
        "https://outlook.office.com/owa/?ItemID=sent-1",
      );
    }
    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(result?.data?.confirmationResult).toMatchObject({
      actionType: "forward_email",
      messageId: "forward-message-2",
      threadId: "thread-1",
      to: "recipient@example.com",
      subject: "Original subject",
    });
  });

  it("does not re-send an already confirmed action", async () => {
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "microsoft" },
    });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [
        {
          type: "tool-sendEmail",
          toolCallId: "tool-1",
          state: "output-available",
          output: {
            success: true,
            actionType: "send_email",
            requiresConfirmation: true,
            confirmationState: "confirmed",
            pendingAction: {
              to: "recipient@example.com",
              cc: null,
              bcc: null,
              subject: "Hello",
              messageHtml: "<p>Hi there</p>",
              from: null,
            },
            confirmationResult: {
              actionType: "send_email",
              messageId: "msg-1",
              threadId: "thr-1",
              externalUrl: "https://outlook.office.com/owa/?ItemID=sent-1",
              to: "recipient@example.com",
              subject: "Hello",
              confirmedAt: "2026-02-22T00:00:00.000Z",
            },
          },
        },
      ],
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(prisma.chatMessage.updateMany).not.toHaveBeenCalled();
    expect(result?.data?.confirmationResult).toMatchObject({
      messageId: "msg-1",
      threadId: "thr-1",
      externalUrl: "https://outlook.office.com/owa/?ItemID=sent-1",
    });
  });

  it("blocks confirm when another confirm is already processing", async () => {
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [
        buildProcessingSendPart({ processingAt: new Date().toISOString() }),
      ],
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(result?.serverError).toBe(
      "Email action confirmation already in progress",
    );
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(prisma.chatMessage.updateMany).not.toHaveBeenCalled();
  });

  it("reclaims stale processing state and sends once", async () => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "google" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [
        buildProcessingSendPart({
          processingAt: "2025-01-01T00:00:00.000Z",
        }),
      ],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thr-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
    expect(prisma.chatMessage.updateMany).toHaveBeenCalledTimes(2);
    expect(result?.data?.confirmationState).toBe("confirmed");
  });

  it("blocks duplicate send when reservation race is lost", async () => {
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.chatMessage.findFirst
      .mockResolvedValueOnce({
        id: "chat-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:00.000Z"),
        parts: [buildPendingSendPart()],
      } as any)
      .mockResolvedValueOnce({
        id: "chat-message-1",
        parts: [buildProcessingSendPart()],
      } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 0 } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(result?.serverError).toBe(
      "Email action confirmation already in progress",
    );
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("falls back to matching assistant message when chat message id is stale", async () => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "google" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst
      .mockResolvedValueOnce(null as any)
      .mockResolvedValueOnce({
        id: "assistant-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:00.000Z"),
        parts: [buildPendingSendPart()],
      } as any);
    prisma.chatMessage.findMany.mockResolvedValue([
      {
        id: "assistant-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:00.000Z"),
        parts: [buildPendingSendPart()],
      },
    ] as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thr-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "stale-message-id",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
    expect(prisma.chatMessage.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.chatMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          role: "assistant",
          chat: {
            id: "chat-1",
            emailAccountId: "ea_1",
          },
        }),
      }),
    );
    expect(prisma.chatMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "assistant-message-1",
        }),
      }),
    );
  });

  it("falls back when the provided chat message exists but does not contain the pending action", async () => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "google" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst
      .mockResolvedValueOnce({
        id: "wrong-message-id",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:00.000Z"),
        parts: [{ type: "text", text: "Different assistant message" }],
      } as any)
      .mockResolvedValueOnce({
        id: "assistant-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:01:00.000Z"),
        parts: [buildProcessingSendPart()],
      } as any);
    prisma.chatMessage.findMany.mockResolvedValue([
      {
        id: "assistant-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:01:00.000Z"),
        parts: [buildPendingSendPart()],
      },
    ] as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thr-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "wrong-message-id",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
    expect(prisma.chatMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          role: "assistant",
          chat: {
            id: "chat-1",
            emailAccountId: "ea_1",
          },
        }),
      }),
    );
    expect(prisma.chatMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "assistant-message-1",
        }),
      }),
    );
  });

  it("confirms using tool lookup when chat message id is omitted", async () => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "google" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findFirst
      .mockResolvedValueOnce(null as any)
      .mockResolvedValueOnce(null as any)
      .mockResolvedValueOnce({
        id: "assistant-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:01.000Z"),
        parts: [buildProcessingSendPart()],
      } as any);
    prisma.chatMessage.findMany.mockResolvedValue([
      {
        id: "assistant-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:00.000Z"),
        parts: [buildPendingSendPart()],
      },
    ] as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thr-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(prisma.chatMessage.findMany).toHaveBeenCalledTimes(1);
    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
  });

  it("waits for pending email persistence for direct confirmations", async () => {
    vi.useFakeTimers();

    (prisma.emailAccount.findUnique as any).mockResolvedValueOnce({
      name: "Owner",
      email: "owner@example.com",
    });

    prisma.chatMessage.findMany
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([
        {
          id: "assistant-message-1",
          chatId: "chat-1",
          updatedAt: new Date("2026-02-23T00:00:00.000Z"),
          parts: [buildPendingSendPart()],
        },
      ] as any);
    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "assistant-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildProcessingSendPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thr-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const resultPromise = confirmAssistantEmailActionForAccount({
      chatId: "chat-1",
      toolCallId: "tool-1",
      actionType: "send_email",
      waitForPersistence: true,
      emailAccountId: "ea_1",
      provider: "google",
      logger: createTestLogger(),
    });

    await vi.runAllTimersAsync();

    const result = await resultPromise;

    expect(result.confirmationState).toBe("confirmed");
    expect(prisma.chatMessage.findMany).toHaveBeenCalledTimes(3);
    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting when mobile confirmation reaches the server before persistence finishes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    (prisma.emailAccount.findUnique as any).mockResolvedValueOnce({
      name: "Owner",
      email: "owner@example.com",
    });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "assistant-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildProcessingSendPart()],
    } as any);
    prisma.chatMessage.findMany.mockImplementation(() =>
      Promise.resolve(
        Date.now() >= 4000
          ? ([
              {
                id: "assistant-message-1",
                chatId: "chat-1",
                updatedAt: new Date("2026-02-23T00:00:00.000Z"),
                parts: [buildPendingSendPart()],
              },
            ] as any)
          : ([] as any),
      ),
    );

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thr-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const resultPromise = confirmAssistantEmailActionForAccount({
      chatId: "chat-1",
      toolCallId: "tool-1",
      actionType: "send_email",
      waitForPersistence: true,
      persistenceWaitMs: 10_000,
      emailAccountId: "ea_1",
      provider: "google",
      logger: createTestLogger(),
    });

    await vi.runAllTimersAsync();

    const result = await resultPromise;

    expect(result.confirmationState).toBe("confirmed");
    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
  });

  it("waits for pending email persistence in the web confirmation action", async () => {
    vi.useFakeTimers();

    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "google" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    prisma.chatMessage.findMany
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([
        {
          id: "assistant-message-1",
          chatId: "chat-1",
          updatedAt: new Date("2026-02-23T00:00:00.000Z"),
          parts: [buildPendingSendPart()],
        },
      ] as any);
    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "assistant-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildProcessingSendPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thr-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const resultPromise = confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    await vi.runAllTimersAsync();

    const result = await resultPromise;

    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(prisma.chatMessage.findMany).toHaveBeenCalledTimes(3);
    expect(sendEmailWithHtml).toHaveBeenCalledTimes(1);
  });

  it("waits when the reservation race fallback re-reads the pending action", async () => {
    vi.useFakeTimers();

    prisma.chatMessage.findFirst
      .mockResolvedValueOnce({
        id: "chat-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:00.000Z"),
        parts: [buildPendingSendPart()],
      } as any)
      .mockResolvedValueOnce(null as any)
      .mockResolvedValueOnce(null as any)
      .mockResolvedValueOnce({
        id: "chat-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:01.000Z"),
        parts: [
          {
            ...buildPendingSendPart(),
            output: {
              ...buildPendingSendPart().output,
              confirmationState: "confirmed",
              confirmationResult: {
                actionType: "send_email",
                messageId: "msg-1",
                threadId: "thr-1",
                to: "recipient@example.com",
                subject: "Hello",
                confirmedAt: "2026-02-23T00:00:01.000Z",
              },
            },
          },
        ],
      } as any);
    prisma.chatMessage.findMany
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([] as any);
    prisma.chatMessage.updateMany.mockResolvedValue({ count: 0 } as any);

    const resultPromise = confirmAssistantEmailActionForAccount({
      chatId: "chat-1",
      chatMessageId: "chat-message-1",
      toolCallId: "tool-1",
      actionType: "send_email",
      waitForPersistence: true,
      emailAccountId: "ea_1",
      provider: "google",
      logger: createTestLogger(),
    });

    await vi.runAllTimersAsync();

    const result = await resultPromise;

    expect(result.confirmationState).toBe("confirmed");
    expect(result.confirmationResult).toMatchObject({
      actionType: "send_email",
      messageId: "msg-1",
      threadId: "thr-1",
    });
    expect(prisma.chatMessage.findFirst).toHaveBeenCalledTimes(4);
    expect(prisma.chatMessage.findMany).toHaveBeenCalledTimes(2);
    expect(createEmailProvider).not.toHaveBeenCalled();
  });

  it("returns not found when chat message id is stale and no fallback candidate matches", async () => {
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.chatMessage.findFirst.mockResolvedValue(null as any);
    prisma.chatMessage.findMany.mockResolvedValue([
      {
        id: "assistant-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:00.000Z"),
        parts: [buildPendingSendPart()],
      },
    ] as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "stale-message-id",
        toolCallId: "tool-missing",
        actionType: "send_email",
      } as any,
    );

    expect(result?.serverError).toBe("Chat message not found");
    expect(prisma.chatMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          role: "assistant",
          chat: {
            id: "chat-1",
            emailAccountId: "ea_1",
          },
        }),
      }),
    );
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(prisma.chatMessage.updateMany).not.toHaveBeenCalled();
  });

  it("clears processing state when provider send fails", async () => {
    mockPendingSendFailure(new Error("send failed"), "google");

    const result = await confirmPendingSendEmail();

    expect(result?.serverError).toBe("Failed to send email");
    expect(prisma.chatMessage.updateMany).toHaveBeenCalledTimes(2);
    const revertedParts = (
      prisma.chatMessage.updateMany.mock.calls[1][0] as any
    ).data.parts as any[];
    expect(revertedParts[0].output.confirmationState).toBe("pending");
  });

  it("shows a sanitized provider reason when an email send is rejected", async () => {
    const providerError = Object.assign(new Error("Graph request failed"), {
      statusCode: 403,
      code: "ErrorSendAsDenied",
      body: JSON.stringify({
        error: {
          code: "ErrorSendAsDenied",
          message:
            "The user does not have permission to send as owner@example.com.",
        },
      }),
    });
    mockPendingSendFailure(providerError);

    const result = await confirmPendingSendEmail();

    expect(result?.serverError).toBe(
      "Failed to send email: The user does not have permission to send as [email].",
    );
  });

  it("shows a sanitized plain-text provider reason when an email send is rejected", async () => {
    const providerError = Object.assign(new Error("Graph request failed"), {
      statusCode: 403,
      code: "ErrorSendRejected",
      body: "Mailbox disabled for owner@example.com.\nTry again later.",
    });
    mockPendingSendFailure(providerError);

    const result = await confirmPendingSendEmail();

    expect(result?.serverError).toBe(
      "Failed to send email: Mailbox disabled for [email]. Try again later.",
    );
  });

  it("merges confirmation into the latest message state before persisting", async () => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "google" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    const processingPart = buildProcessingSendPart({
      processingAt: "2026-02-23T00:01:00.000Z",
    });
    const latestTextPart = { type: "text", text: "new assistant note" };

    let storedMessage = {
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingSendPart()],
    };

    prisma.chatMessage.findFirst.mockImplementation(
      async () => ({ ...storedMessage }) as any,
    );

    prisma.chatMessage.updateMany.mockImplementation(async (args) => {
      const where = args.where as { updatedAt?: Date };
      const nextParts = (args.data as { parts: unknown[] }).parts;

      if (where.updatedAt?.toISOString() === "2026-02-23T00:00:00.000Z") {
        storedMessage = {
          ...storedMessage,
          updatedAt: new Date("2026-02-23T00:01:00.000Z"),
          parts: [processingPart],
        };
        return { count: 1 } as any;
      }

      storedMessage = {
        ...storedMessage,
        updatedAt: new Date("2026-02-23T00:03:00.000Z"),
        parts: nextParts as any[],
      };
      return { count: 1 } as any;
    });

    const sendEmailWithHtml = vi.fn().mockImplementation(async () => {
      storedMessage = {
        ...storedMessage,
        updatedAt: new Date("2026-02-23T00:02:00.000Z"),
        parts: [processingPart, latestTextPart],
      };

      return {
        messageId: "msg-1",
        threadId: "thr-1",
      };
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(storedMessage.parts).toHaveLength(2);
    expect((storedMessage.parts[0] as any).output.confirmationState).toBe(
      "confirmed",
    );
    expect((storedMessage.parts[1] as any).text).toBe("new assistant note");
  });

  it("retries persisting confirmed state before succeeding", async () => {
    (prisma.emailAccount.findUnique as any)
      .mockResolvedValueOnce({
        email: "owner@example.com",
        account: { userId: "u1", provider: "google" },
      })
      .mockResolvedValueOnce({
        name: "Owner",
        email: "owner@example.com",
      });

    let storedMessage = {
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingSendPart()],
    };

    prisma.chatMessage.findFirst.mockImplementation(
      async () => ({ ...storedMessage }) as any,
    );

    let persistAttempts = 0;
    prisma.chatMessage.updateMany.mockImplementation(async (args) => {
      const where = args.where as { updatedAt?: Date };

      if (where.updatedAt?.toISOString() === "2026-02-23T00:00:00.000Z") {
        storedMessage = {
          ...storedMessage,
          updatedAt: new Date("2026-02-23T00:01:00.000Z"),
          parts: (args.data as { parts: unknown[] }).parts as any[],
        };
        return { count: 1 } as any;
      }

      persistAttempts += 1;
      if (persistAttempts < 3) {
        return { count: 0 } as any;
      }

      storedMessage = {
        ...storedMessage,
        updatedAt: new Date("2026-02-23T00:02:00.000Z"),
        parts: (args.data as { parts: unknown[] }).parts as any[],
      };
      return { count: 1 } as any;
    });

    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "msg-1",
      threadId: "thr-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      sendEmailWithHtml,
    } as any);

    const result = await confirmAssistantEmailAction(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
        actionType: "send_email",
      } as any,
    );

    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(prisma.chatMessage.updateMany).toHaveBeenCalledTimes(4);
  });
});

describe("confirmAssistantSaveMemory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for pending memory persistence when waitForPersistence is enabled", async () => {
    vi.useFakeTimers();

    prisma.chatMessage.findMany
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([
        {
          id: "assistant-message-1",
          chatId: "chat-1",
          updatedAt: new Date("2026-02-23T00:00:00.000Z"),
          parts: [buildPendingSaveMemoryPart()],
        },
      ] as any);
    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "assistant-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildProcessingSaveMemoryPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);
    prisma.chatMemory.findFirst.mockResolvedValue(null);
    prisma.chatMemory.create.mockResolvedValue({ id: "memory-1" } as any);

    const resultPromise = confirmAssistantSaveMemoryForAccount({
      chatId: "chat-1",
      toolCallId: "tool-1",
      waitForPersistence: true,
      emailAccountId: "ea_1",
      logger: createTestLogger(),
    });

    await vi.runAllTimersAsync();

    const result = await resultPromise;

    expect(result.confirmationState).toBe("confirmed");
    expect(prisma.chatMessage.findMany).toHaveBeenCalledTimes(3);
    expect(prisma.chatMemory.create).toHaveBeenCalledTimes(1);
  });

  it("waits for pending memory persistence in the web confirmation action", async () => {
    vi.useFakeTimers();

    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.chatMessage.findMany
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([
        {
          id: "assistant-message-1",
          chatId: "chat-1",
          updatedAt: new Date("2026-02-23T00:00:00.000Z"),
          parts: [buildPendingSaveMemoryPart()],
        },
      ] as any);
    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "assistant-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildProcessingSaveMemoryPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);
    prisma.chatMemory.findFirst.mockResolvedValue(null);
    prisma.chatMemory.create.mockResolvedValue({ id: "memory-1" } as any);

    const resultPromise = confirmAssistantSaveMemory(
      "ea_1" as any,
      {
        chatId: "chat-1",
        toolCallId: "tool-1",
      } as any,
    );

    await vi.runAllTimersAsync();

    const result = await resultPromise;

    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(prisma.chatMessage.findMany).toHaveBeenCalledTimes(3);
    expect(prisma.chatMemory.create).toHaveBeenCalledTimes(1);
  });

  it("persists a pending memory after confirmation", async () => {
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingSaveMemoryPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);
    prisma.chatMemory.findFirst.mockResolvedValue(null);
    prisma.chatMemory.create.mockResolvedValue({ id: "memory-1" } as any);

    const result = await confirmAssistantSaveMemory(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
      } as any,
    );

    expect(prisma.chatMemory.create).toHaveBeenCalledWith({
      data: {
        id: getChatMemoryId(
          "ea_1",
          "Prefer formal replies with the standard confidential footer.",
        ),
        content: "Prefer formal replies with the standard confidential footer.",
        chatId: "chat-1",
        emailAccountId: "ea_1",
      },
    });
    expect(result?.data?.confirmationState).toBe("confirmed");
    expect(result?.data?.confirmationResult).toEqual(
      expect.objectContaining({
        content: "Prefer formal replies with the standard confidential footer.",
      }),
    );

    const processingParts = (
      prisma.chatMessage.updateMany.mock.calls[0][0] as any
    ).data.parts as any[];
    expect(processingParts[0].output.confirmationState).toBe("processing");

    const confirmedParts = (
      prisma.chatMessage.updateMany.mock.calls[1][0] as any
    ).data.parts as any[];
    expect(confirmedParts[0].output.confirmationState).toBe("confirmed");
    expect(confirmedParts[0].output.confirmationResult.content).toBe(
      "Prefer formal replies with the standard confidential footer.",
    );
  });

  it("marks confirmed memory as deduplicated when it already exists", async () => {
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingSaveMemoryPart()],
    } as any);

    prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);
    prisma.chatMemory.findFirst.mockResolvedValue({ id: "existing-memory" });

    const result = await confirmAssistantSaveMemory(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
      } as any,
    );

    expect(prisma.chatMemory.create).not.toHaveBeenCalled();
    expect(result?.data?.confirmationResult).toEqual(
      expect.objectContaining({
        deduplicated: true,
      }),
    );
  });

  it("returns a save-memory specific in-progress error", async () => {
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "u1", provider: "google" },
    });

    prisma.chatMessage.findFirst.mockResolvedValue({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildProcessingSaveMemoryPart()],
    } as any);

    const result = await confirmAssistantSaveMemory(
      "ea_1" as any,
      {
        chatId: "chat-1",
        chatMessageId: "chat-message-1",
        toolCallId: "tool-1",
      } as any,
    );

    expect(result?.serverError).toBe(
      "Memory save confirmation already in progress",
    );
    expect(prisma.chatMessage.updateMany).not.toHaveBeenCalled();
    expect(prisma.chatMemory.create).not.toHaveBeenCalled();
  });

  it("returns the confirmed memory when another request wins the reservation race", async () => {
    const confirmationResult = {
      content: "Prefer formal replies with the standard confidential footer.",
      confirmedAt: "2026-02-23T00:01:00.000Z",
    };

    prisma.chatMessage.findFirst
      .mockResolvedValueOnce({
        id: "chat-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:00:00.000Z"),
        parts: [buildPendingSaveMemoryPart()],
      } as any)
      .mockResolvedValueOnce({
        id: "chat-message-1",
        chatId: "chat-1",
        updatedAt: new Date("2026-02-23T00:01:00.000Z"),
        parts: [
          {
            ...buildPendingSaveMemoryPart(),
            output: {
              ...buildPendingSaveMemoryPart().output,
              confirmationState: "confirmed",
              confirmationResult,
            },
          },
        ],
      } as any);
    prisma.chatMessage.updateMany.mockResolvedValue({ count: 0 } as any);

    const result = await confirmAssistantSaveMemoryForAccount({
      chatId: "chat-1",
      chatMessageId: "chat-message-1",
      toolCallId: "tool-1",
      emailAccountId: "ea_1",
      logger: createTestLogger(),
    });

    expect(result).toMatchObject({
      confirmationState: "confirmed",
      confirmationResult,
    });
    expect(prisma.chatMessage.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.chatMemory.findFirst).not.toHaveBeenCalled();
    expect(prisma.chatMemory.create).not.toHaveBeenCalled();
  });
});

function buildPendingSendPart() {
  return {
    type: "tool-sendEmail",
    toolCallId: "tool-1",
    state: "output-available",
    output: {
      success: true,
      actionType: "send_email",
      requiresConfirmation: true,
      confirmationState: "pending",
      emailAccountId: "ea_1",
      pendingAction: {
        to: "recipient@example.com",
        cc: null,
        bcc: null,
        subject: "Hello",
        messageHtml: "<p>Hi there</p>",
        from: null,
      },
    },
  };
}

function buildProcessingSendPart({
  processingAt = new Date().toISOString(),
}: {
  processingAt?: string;
} = {}) {
  return {
    ...buildPendingSendPart(),
    output: {
      ...buildPendingSendPart().output,
      confirmationState: "processing",
      confirmationProcessingAt: processingAt,
    },
  };
}

function mockPendingSendFailure(error: unknown, provider = "microsoft") {
  (prisma.emailAccount.findUnique as any)
    .mockResolvedValueOnce({
      email: "owner@example.com",
      account: { userId: "u1", provider },
    })
    .mockResolvedValueOnce({
      name: "Owner",
      email: "owner@example.com",
    });

  prisma.chatMessage.findFirst
    .mockResolvedValueOnce({
      id: "chat-message-1",
      chatId: "chat-1",
      updatedAt: new Date("2026-02-23T00:00:00.000Z"),
      parts: [buildPendingSendPart()],
    } as any)
    // The reload sees the processing lease this request just saved.
    .mockImplementationOnce(
      async () =>
        ({
          id: "chat-message-1",
          parts: (prisma.chatMessage.updateMany.mock.calls[0][0] as any).data
            .parts,
        }) as any,
    );

  prisma.chatMessage.updateMany.mockResolvedValue({ count: 1 } as any);

  vi.mocked(createEmailProvider).mockResolvedValue({
    sendEmailWithHtml: vi.fn().mockRejectedValue(error),
  } as any);
}

function confirmPendingSendEmail() {
  return confirmAssistantEmailAction(
    "ea_1" as any,
    {
      chatId: "chat-1",
      chatMessageId: "chat-message-1",
      toolCallId: "tool-1",
      actionType: "send_email",
    } as any,
  );
}

function buildPendingReplyPart(content = "Thanks!") {
  return {
    type: "tool-replyEmail",
    toolCallId: "tool-1",
    state: "output-available",
    output: {
      success: true,
      actionType: "reply_email",
      requiresConfirmation: true,
      confirmationState: "pending",
      emailAccountId: "ea_1",
      pendingAction: {
        messageId: "source-message-1",
        content,
      },
      reference: {
        messageId: "source-message-1",
        threadId: "thread-1",
        from: "sender@example.com",
        subject: "Original subject",
      },
    },
  };
}

function buildPendingForwardPart() {
  return {
    type: "tool-forwardEmail",
    toolCallId: "tool-1",
    state: "output-available",
    output: {
      success: true,
      actionType: "forward_email",
      requiresConfirmation: true,
      confirmationState: "pending",
      emailAccountId: "ea_1",
      pendingAction: {
        messageId: "source-message-1",
        to: "recipient@example.com",
        cc: null,
        bcc: null,
        content: "FYI",
      },
      reference: {
        messageId: "source-message-1",
        threadId: "thread-1",
        from: "sender@example.com",
        subject: "Original subject",
      },
    },
  };
}

function buildPendingSaveMemoryPart() {
  return {
    type: "tool-saveMemory",
    toolCallId: "tool-1",
    state: "output-available",
    output: {
      success: true,
      actionType: "save_memory",
      requiresConfirmation: true,
      confirmationState: "pending",
      content: "Prefer formal replies with the standard confidential footer.",
      reason: "Confirmation required before saving inferred memory.",
    },
  };
}

function buildProcessingSaveMemoryPart({
  processingAt = new Date().toISOString(),
}: {
  processingAt?: string;
} = {}) {
  return {
    ...buildPendingSaveMemoryPart(),
    output: {
      ...buildPendingSaveMemoryPart().output,
      confirmationState: "processing",
      confirmationProcessingAt: processingAt,
    },
  };
}
