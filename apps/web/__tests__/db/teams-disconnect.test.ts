import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { saveExtractedChatMemories } from "@/utils/ai/assistant/save-chat-memory";
import { linkDirectMessageChannel } from "@/utils/messaging/chat-sdk/link-channel";
import { changeTeamsChatAccount } from "@/utils/messaging/providers/teams/change-account";
import { getPendingTeamsMemoryChatId } from "@/utils/messaging/providers/teams/pending-memory";
import { disconnectTeamsAccounts } from "@/utils/messaging/providers/teams/disconnect";
import prisma from "@/utils/prisma";

const userId = "teams-disconnect-test";
const sender = { teamId: "tenant-a", providerUserId: "sender" };

describe.skipIf(!process.env.RUN_DB_TESTS)("Teams disconnect", () => {
  beforeEach(async () => {
    await cleanup();
    await prisma.user.create({
      data: { id: userId, email: "teams-disconnect@example.com" },
    });
    for (const key of ["first", "second", "other"]) {
      const account = await prisma.account.create({
        data: {
          userId,
          provider: "google",
          providerAccountId: `${userId}-${key}`,
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: `${userId}-${key}`,
          email: `teams-disconnect-${key}@example.com`,
          userId,
          accountId: account.id,
        },
      });
    }
  });
  afterAll(cleanup);

  it("moves only the relinked mailbox's enabled Teams routes to its new user", async () => {
    const link = {
      provider: "TEAMS",
      emailAccountId: `${userId}-first`,
      teamName: null,
      ...sender,
    } as const;
    const first = await linkDirectMessageChannel(link);
    const other = await linkDirectMessageChannel({
      ...link,
      emailAccountId: `${userId}-other`,
    });
    await prisma.messagingRoute.create({
      data: {
        messagingChannelId: first.id,
        purpose: "FOLLOW_UPS",
        targetType: "DIRECT_MESSAGE",
        targetId: sender.providerUserId,
      },
    });
    await linkDirectMessageChannel({ ...link, providerUserId: "replacement" });
    const updated = await prisma.messagingChannel.findUniqueOrThrow({
      where: { id: first.id },
      include: { routes: { orderBy: { purpose: "asc" } } },
    });
    expect(updated.providerUserId).toBe("replacement");
    expect(updated.routes).toHaveLength(2);
    expect(updated.routes).toEqual(
      expect.arrayContaining(
        ["FOLLOW_UPS", "RULE_NOTIFICATIONS"].map((purpose) =>
          expect.objectContaining({
            purpose,
            targetId: "replacement",
            targetType: "DIRECT_MESSAGE",
          }),
        ),
      ),
    );
    expect(
      await prisma.messagingRoute.findFirstOrThrow({
        where: { messagingChannelId: other.id },
      }),
    ).toMatchObject({ targetId: sender.providerUserId });
  });

  it("preserves the previous mailbox history when another account takes over a Teams DM", async () => {
    const teamsThreadId = "teams-web-unlink";
    const previousEmailAccountId = `${userId}-first`;
    const emailAccountId = `${userId}-second`;
    const memoryScope = "teams:test:first";
    const sourceChat = await prisma.chat.create({
      data: {
        teamsThreadId,
        emailAccountId: previousEmailAccountId,
        messages: {
          create: {
            role: "user",
            parts: [],
            metadata: { pendingMemoryExtractionFor: memoryScope },
          },
        },
      },
    });
    expect(
      await getPendingTeamsMemoryChatId({
        emailAccountId: previousEmailAccountId,
        memoryScope,
        batchSize: 6,
      }),
    ).toBeUndefined();
    await changeTeamsChatAccount({
      teamsThreadId,
      previousEmailAccountId,
      emailAccountId,
    });
    // A web run that started before the switch must finish on its original chat.
    await prisma.chatMessage.create({
      data: { chatId: sourceChat.id, role: "assistant", parts: [] },
    });
    expect(
      await getPendingTeamsMemoryChatId({
        emailAccountId: previousEmailAccountId,
        memoryScope,
        batchSize: 6,
      }),
    ).toBe(sourceChat.id);
    expect(
      await getPendingTeamsMemoryChatId({
        emailAccountId,
        memoryScope,
        batchSize: 6,
      }),
    ).toBeUndefined();
    const chats = await prisma.chat.findMany({
      where: { emailAccount: { userId } },
      include: { messages: true },
    });
    expect(chats).toHaveLength(2);
    expect(
      chats.find((chat) => chat.teamsThreadId === teamsThreadId),
    ).toMatchObject({
      emailAccountId,
      messages: [],
    });
    expect(
      chats.find((chat) => chat.emailAccountId === previousEmailAccountId)
        ?.messages,
    ).toHaveLength(2);
  });

  it.each([
    1, 2, 3,
  ])("prioritizes the active batch over an older detached chat with %i pending messages", async (count) => {
    const emailAccountId = `${userId}-first`;
    const memoryScope = "teams:test:first";
    const pending = {
      role: "user",
      parts: [],
      metadata: { pendingMemoryExtractionFor: memoryScope },
    };
    const detached = await prisma.chat.create({
      data: {
        emailAccountId,
        messages: {
          create: Array.from({ length: count }, () => ({
            ...pending,
            createdAt: new Date(0),
          })),
        },
      },
    });
    const active = await prisma.chat.create({
      data: {
        emailAccountId,
        teamsThreadId: "active-thread",
        messages: { create: [pending, pending] },
      },
    });
    const scope = { emailAccountId, memoryScope, batchSize: 2 };
    expect(await getPendingTeamsMemoryChatId(scope)).toBe(active.id);
    await prisma.chatMessage.updateMany({
      where: { chatId: active.id },
      data: { metadata: {} },
    });
    expect(await getPendingTeamsMemoryChatId(scope)).toBe(detached.id);
  });

  it.each([
    "first",
    "other",
  ])("detaches the DM owned by %s without changing other identities or providers", async (owner) => {
    const links = [
      { key: "first", ...sender, provider: "TEAMS" },
      { key: "second", ...sender, provider: "TEAMS" },
      {
        key: "other",
        ...sender,
        provider: "TEAMS",
        providerUserId: "someone-else",
      },
      { key: "first", ...sender, provider: "TEAMS", teamId: "tenant-b" },
      { key: "first", ...sender, provider: "TELEGRAM" },
    ] as const;
    for (const { key, ...link } of links) {
      await prisma.messagingChannel.create({
        data: {
          ...link,
          emailAccountId: `${userId}-${key}`,
          routes: {
            create: {
              purpose: "RULE_NOTIFICATIONS",
              targetType: "DIRECT_MESSAGE",
              targetId: link.providerUserId,
            },
          },
        },
      });
    }
    const teamsThreadId = "teams-disconnect-test-dm";
    const source = await prisma.chat.create({
      include: { messages: true },
      data: {
        teamsThreadId,
        emailAccountId: `${userId}-${owner}`,
        messages: {
          create: {
            role: "user",
            parts: [{ type: "text", text: "Original message" }],
          },
        },
      },
    });
    expect(await disconnectTeamsAccounts({ ...sender, teamsThreadId })).toBe(2);
    const original = await prisma.chat.findFirstOrThrow({
      where: { emailAccountId: `${userId}-${owner}`, deletedAt: null },
      include: { messages: true },
    });
    expect(original.id).toBe(source.id);
    expect(original.teamsThreadId).toBeNull();
    expect(original.messages).toMatchObject([
      { parts: [{ type: "text", text: "Original message" }] },
    ]);
    const freshChat = await prisma.chat.upsert({
      where: { teamsThreadId },
      create: { teamsThreadId, emailAccountId: `${userId}-second` },
      update: {},
      include: { messages: true },
    });
    expect(freshChat.id).not.toBe(source.id);
    expect(freshChat.emailAccountId).toBe(`${userId}-second`);
    expect(freshChat.messages).toEqual([]);
    // Extraction began before disconnect, but completes after the DM ID is reused.
    await saveExtractedChatMemories({
      emailAccountId: source.emailAccountId,
      chatId: source.id,
      memories: [{ content: "Prefer short summaries" }],
    });
    expect(
      await prisma.chatMemory.findMany({
        where: { emailAccountId: source.emailAccountId },
        select: { chatId: true },
      }),
    ).toEqual([{ chatId: original.id }]);
    expect(await disconnectTeamsAccounts({ ...sender, teamsThreadId })).toBe(0);
    expect(
      await prisma.chat.findUnique({ where: { teamsThreadId } }),
    ).not.toBeNull();
    const channels = await prisma.messagingChannel.findMany({
      where: { emailAccount: { userId } },
      include: { routes: true },
    });
    expect(channels).toHaveLength(5);
    for (const channel of channels) {
      const revoked =
        channel.provider === "TEAMS" &&
        channel.teamId === sender.teamId &&
        channel.providerUserId === sender.providerUserId;
      expect(channel.isConnected).toBe(!revoked);
      expect(channel.routes).toHaveLength(revoked ? 0 : 1);
    }
  });
});

async function cleanup() {
  await prisma.user.deleteMany({ where: { id: userId } });
}
