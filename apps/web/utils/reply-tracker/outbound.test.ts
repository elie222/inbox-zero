import { describe, it, expect, vi, beforeEach } from "vitest";
import { handleOutboundReply } from "./outbound";
import prisma from "@/utils/__mocks__/prisma";
import { aiDetermineThreadStatus } from "@/utils/ai/reply/determine-thread-status";
import {
  applyThreadStatusLabel,
  removeConflictingThreadStatusLabels,
} from "./label-helpers";
import {
  messageFailsStatusRuleConditions,
  updateThreadTrackers,
} from "@/utils/reply-tracker/handle-conversation-status";
import {
  getEmailAccount,
  getMockMessage,
  createTestLogger,
} from "@/__tests__/helpers";
import { SystemType } from "@/generated/prisma/enums";
import {
  acquireOutboundThreadStatusLock,
  clearOutboundThreadStatusLock,
  markOutboundThreadStatusProcessed,
} from "@/utils/redis/outbound-thread-status";

vi.mock("@/utils/prisma");
vi.mock("@/utils/ai/reply/determine-thread-status");
vi.mock("./label-helpers");
vi.mock("@/utils/reply-tracker/handle-conversation-status");
vi.mock("@/utils/redis/outbound-thread-status", () => ({
  acquireOutboundThreadStatusLock: vi.fn(),
  clearOutboundThreadStatusLock: vi.fn(),
  markOutboundThreadStatusProcessed: vi.fn(),
}));

describe("handleOutboundReply", () => {
  const logger = createTestLogger();
  const emailAccount = getEmailAccount();
  const provider = {
    getThreadMessages: vi.fn(),
    isSentMessage: vi.fn(
      (message: { headers: { from: string } }) =>
        message.headers.from === emailAccount.email,
    ),
    getSendAsAddresses: vi.fn().mockResolvedValue([]),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(acquireOutboundThreadStatusLock).mockResolvedValue(
      "lock-token-1",
    );
    vi.mocked(markOutboundThreadStatusProcessed).mockResolvedValue(true);
    vi.mocked(clearOutboundThreadStatusLock).mockResolvedValue(true);
  });

  it("should proceed with processing even if the message is not the latest in the thread", async () => {
    const message = getMockMessage({ id: "sent-msg-1", threadId: "thread1" });
    const latestMessage = getMockMessage({
      id: "newer-msg-2",
      threadId: "thread1",
    });

    // Mock all conversation status rules enabled
    prisma.rule.findMany.mockResolvedValue([
      { systemType: SystemType.AWAITING_REPLY },
      { systemType: SystemType.TO_REPLY },
      { systemType: SystemType.ACTIONED },
    ] as any);

    // Mock thread messages - sortByInternalDate sorts asc by default (oldest first)
    // We mock getThreadMessages to return messages that our internal sortByInternalDate will sort
    provider.getThreadMessages.mockResolvedValue([message, latestMessage]);

    // Mock AI status
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.AWAITING_REPLY,
      rationale: "Waiting for response",
    });

    await handleOutboundReply({
      emailAccount,
      message: message as any,
      provider: provider as any,
      logger,
    });

    // Verify it didn't return early
    expect(aiDetermineThreadStatus).toHaveBeenCalled();
    expect(provider.getSendAsAddresses).not.toHaveBeenCalled();
    expect(messageFailsStatusRuleConditions).not.toHaveBeenCalled();
    expect(applyThreadStatusLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        systemType: SystemType.AWAITING_REPLY,
      }),
    );
    expect(updateThreadTrackers).toHaveBeenCalled();
    expect(markOutboundThreadStatusProcessed).toHaveBeenCalledWith({
      emailAccountId: emailAccount.id,
      threadId: message.threadId,
      messageId: message.id,
      lockToken: "lock-token-1",
    });
    expect(clearOutboundThreadStatusLock).not.toHaveBeenCalled();
  });

  it("tracks a conversation with an external recipient without AI in Auto Reminders' external mode", async () => {
    const message = getMockMessage({
      id: "sent-msg-1",
      threadId: "thread1",
      from: emailAccount.email,
      to: "client@other-company.example",
    });
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpReminderMode: "EXTERNAL",
      followUpAwaitingReplyDays: 3,
    } as any);
    prisma.rule.findMany.mockResolvedValue([]);
    provider.getThreadMessages.mockResolvedValue([message]);

    await handleOutboundReply({
      emailAccount,
      message: message as any,
      provider: provider as any,
      logger,
    });

    expect(aiDetermineThreadStatus).not.toHaveBeenCalled();
    expect(applyThreadStatusLabel).toHaveBeenCalledWith(
      expect.objectContaining({ systemType: SystemType.AWAITING_REPLY }),
    );
    expect(updateThreadTrackers).toHaveBeenCalledWith(
      expect.objectContaining({ status: SystemType.AWAITING_REPLY }),
    );
    expect(markOutboundThreadStatusProcessed).toHaveBeenCalled();
  });

  it("does not mark an older sent message awaiting when the other side has since replied, in external mode", async () => {
    const message = {
      ...getMockMessage({
        id: "sent-msg-1",
        threadId: "thread1",
        from: emailAccount.email,
        to: "client@other-company.example",
      }),
      internalDate: "1700000000000",
    };
    const reply = {
      ...getMockMessage({
        id: "reply-msg-2",
        threadId: "thread1",
        from: "client@other-company.example",
        to: emailAccount.email,
      }),
      internalDate: "1700000600000",
    };
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpReminderMode: "EXTERNAL",
      followUpAwaitingReplyDays: 3,
    } as any);
    prisma.rule.findMany.mockResolvedValue([]);
    provider.getThreadMessages.mockResolvedValue([reply, message]);

    await handleOutboundReply({
      emailAccount,
      message: message as any,
      provider: provider as any,
      logger,
    });

    expect(applyThreadStatusLabel).not.toHaveBeenCalled();
    expect(updateThreadTrackers).not.toHaveBeenCalled();
    expect(markOutboundThreadStatusProcessed).toHaveBeenCalled();
  });

  it("leaves a conversation inside the user's own domain to the AI in external mode", async () => {
    const message = getMockMessage({
      id: "sent-msg-1",
      threadId: "thread1",
      from: "me@company.example",
      to: "colleague@company.example",
    });
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpReminderMode: "EXTERNAL",
      followUpAwaitingReplyDays: 3,
    } as any);
    prisma.rule.findMany.mockResolvedValue([]);

    await handleOutboundReply({
      emailAccount: getEmailAccount({ email: "me@company.example" }),
      message: message as any,
      provider: provider as any,
      logger,
    });

    expect(applyThreadStatusLabel).not.toHaveBeenCalled();
    expect(acquireOutboundThreadStatusLock).not.toHaveBeenCalled();
  });

  it("should return early if outbound tracking is disabled", async () => {
    const message = getMockMessage({ id: "sent-msg-1", threadId: "thread1" });

    // Mock no enabled rules
    prisma.rule.findMany.mockResolvedValue([]);

    await handleOutboundReply({
      emailAccount,
      message: message as any,
      provider: provider as any,
      logger,
    });

    expect(provider.getThreadMessages).not.toHaveBeenCalled();
    expect(aiDetermineThreadStatus).not.toHaveBeenCalled();
    expect(acquireOutboundThreadStatusLock).not.toHaveBeenCalled();
  });

  it("should return early when outbound thread status is already processed", async () => {
    const message = getMockMessage({ id: "sent-msg-1", threadId: "thread1" });

    prisma.rule.findMany.mockResolvedValue([
      { systemType: SystemType.TO_REPLY },
    ] as any);
    vi.mocked(acquireOutboundThreadStatusLock).mockResolvedValue(null);

    await handleOutboundReply({
      emailAccount,
      message: message as any,
      provider: provider as any,
      logger,
    });

    expect(provider.getThreadMessages).not.toHaveBeenCalled();
    expect(aiDetermineThreadStatus).not.toHaveBeenCalled();
    expect(markOutboundThreadStatusProcessed).not.toHaveBeenCalled();
    expect(clearOutboundThreadStatusLock).not.toHaveBeenCalled();
  });

  it("should skip labeling when the determined status rule is disabled", async () => {
    const message = getMockMessage({ id: "sent-msg-1", threadId: "thread1" });

    // Only TO_REPLY is enabled — AWAITING_REPLY is not
    prisma.rule.findMany.mockResolvedValue([
      { systemType: SystemType.TO_REPLY },
    ] as any);

    provider.getThreadMessages.mockResolvedValue([message]);

    // AI picks AWAITING_REPLY, but that rule is disabled
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.AWAITING_REPLY,
      rationale: "Waiting for response",
    });

    await handleOutboundReply({
      emailAccount,
      message: message as any,
      provider: provider as any,
      logger,
    });

    expect(aiDetermineThreadStatus).toHaveBeenCalled();
    expect(applyThreadStatusLabel).not.toHaveBeenCalled();
    expect(updateThreadTrackers).not.toHaveBeenCalled();
  });

  it("should clear idempotency lock if processing exits early", async () => {
    const message = getMockMessage({ id: "sent-msg-1", threadId: "thread1" });

    prisma.rule.findMany.mockResolvedValue([
      { systemType: SystemType.TO_REPLY },
    ] as any);
    provider.getThreadMessages.mockResolvedValue([]);

    await handleOutboundReply({
      emailAccount,
      message: message as any,
      provider: provider as any,
      logger,
    });

    expect(aiDetermineThreadStatus).not.toHaveBeenCalled();
    expect(markOutboundThreadStatusProcessed).not.toHaveBeenCalled();
    expect(clearOutboundThreadStatusLock).toHaveBeenCalledWith({
      emailAccountId: emailAccount.id,
      threadId: message.threadId,
      messageId: message.id,
      lockToken: "lock-token-1",
    });
  });

  it("should skip filing assistant notifications without calling the AI", async () => {
    const message = getMockMessage({
      id: "filing-msg-1",
      threadId: "thread1",
      from: `Inbox Zero Assistant <${emailAccount.email}>`,
      to: emailAccount.email,
      subject: "✓ Filed Receipt.pdf",
    });

    await handleOutboundReply({
      emailAccount,
      message: message as any,
      provider: provider as any,
      logger,
    });

    expect(acquireOutboundThreadStatusLock).not.toHaveBeenCalled();
    expect(provider.getThreadMessages).not.toHaveBeenCalled();
    expect(aiDetermineThreadStatus).not.toHaveBeenCalled();
    expect(applyThreadStatusLabel).not.toHaveBeenCalled();
    expect(updateThreadTrackers).not.toHaveBeenCalled();
  });

  it("should leave filing assistant messages out of the thread sent to the AI", async () => {
    const message = getMockMessage({
      id: "sent-msg-1",
      threadId: "thread1",
      from: emailAccount.email,
      to: "sender@example.com",
    });
    const filingNotification = getMockMessage({
      id: "filing-msg-1",
      threadId: "thread1",
      from: emailAccount.email,
      to: emailAccount.email,
      subject: "✓ Filed Receipt.pdf",
    });

    prisma.rule.findMany.mockResolvedValue([
      { systemType: SystemType.AWAITING_REPLY },
    ] as any);
    provider.getThreadMessages.mockResolvedValue([message, filingNotification]);
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.AWAITING_REPLY,
      rationale: "Waiting for response",
    });

    await handleOutboundReply({
      emailAccount,
      message: message as any,
      provider: provider as any,
      logger,
    });

    const { threadMessages } = vi.mocked(aiDetermineThreadStatus).mock
      .calls[0][0];
    expect(threadMessages.map((m) => m.id)).toEqual(["sent-msg-1"]);
    expect(applyThreadStatusLabel).toHaveBeenCalled();
  });

  it("skips the status when the correspondent fails that status rule's conditions", async () => {
    const inbound = getMockMessage({
      id: "inbound-1",
      threadId: "thread1",
      from: "chat@support.example",
      to: emailAccount.email,
    });
    const reply = getMockMessage({
      id: "sent-msg-1",
      threadId: "thread1",
      from: emailAccount.email,
      to: "chat@support.example",
    });
    const awaitingRule = {
      systemType: SystemType.AWAITING_REPLY,
      groupId: "awaiting-group",
    };
    prisma.rule.findMany.mockResolvedValue([awaitingRule] as any);
    provider.getThreadMessages.mockResolvedValue([inbound, reply]);
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.AWAITING_REPLY,
      rationale: "Waiting for response",
    });
    vi.mocked(messageFailsStatusRuleConditions).mockResolvedValue(true);

    await handleOutboundReply({
      emailAccount,
      message: reply as any,
      provider: provider as any,
      logger,
    });

    expect(messageFailsStatusRuleConditions).toHaveBeenCalledWith(
      expect.objectContaining(awaitingRule),
      expect.objectContaining({ id: "inbound-1" }),
    );
    expect(applyThreadStatusLabel).not.toHaveBeenCalled();
    expect(removeConflictingThreadStatusLabels).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread1",
        systemType: null,
      }),
    );
    expect(updateThreadTrackers).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "thread1", status: null }),
    );
    expect(markOutboundThreadStatusProcessed).toHaveBeenCalled();
  });

  it("applies the status without a condition check when no one else has written in the thread", async () => {
    const newEmail = getMockMessage({
      id: "sent-msg-1",
      threadId: "thread1",
      from: emailAccount.email,
      to: "client@client.example",
    });
    prisma.rule.findMany.mockResolvedValue([
      { systemType: SystemType.AWAITING_REPLY, from: "@client.example" },
    ] as any);
    provider.getThreadMessages.mockResolvedValue([newEmail]);
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.AWAITING_REPLY,
      rationale: "Waiting for response",
    });

    await handleOutboundReply({
      emailAccount,
      message: newEmail as any,
      provider: provider as any,
      logger,
    });

    expect(messageFailsStatusRuleConditions).not.toHaveBeenCalled();
    expect(applyThreadStatusLabel).toHaveBeenCalledWith(
      expect.objectContaining({ systemType: SystemType.AWAITING_REPLY }),
    );
  });

  it("applies the status when the correspondent meets that status rule's conditions", async () => {
    const inbound = getMockMessage({
      id: "inbound-1",
      threadId: "thread1",
      from: "client@client.example",
      to: emailAccount.email,
    });
    const reply = getMockMessage({
      id: "sent-msg-1",
      threadId: "thread1",
      from: emailAccount.email,
      to: "client@client.example",
    });
    prisma.rule.findMany.mockResolvedValue([
      { systemType: SystemType.AWAITING_REPLY, groupId: "awaiting-group" },
    ] as any);
    provider.getThreadMessages.mockResolvedValue([inbound, reply]);
    vi.mocked(aiDetermineThreadStatus).mockResolvedValue({
      status: SystemType.AWAITING_REPLY,
      rationale: "Waiting for response",
    });
    vi.mocked(messageFailsStatusRuleConditions).mockResolvedValue(false);

    await handleOutboundReply({
      emailAccount,
      message: reply as any,
      provider: provider as any,
      logger,
    });

    expect(applyThreadStatusLabel).toHaveBeenCalledWith(
      expect.objectContaining({ systemType: SystemType.AWAITING_REPLY }),
    );
  });
});
