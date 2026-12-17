import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { saveExtractedChatMemories } from "@/utils/ai/assistant/save-chat-memory";
import { changeTeamsChatAccount } from "@/utils/messaging/providers/teams/change-account";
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

  it("preserves the previous mailbox history when another account takes over a Teams DM", async () => {
    const chatId = "teams-web-unlink";
    const previousEmailAccountId = `${userId}-first`;
    const emailAccountId = `${userId}-second`;
    await prisma.chat.create({
      data: {
        id: chatId,
        emailAccountId: previousEmailAccountId,
        messages: { create: { role: "user", parts: [] } },
      },
    });
    await changeTeamsChatAccount({
      chatId,
      previousEmailAccountId,
      emailAccountId,
    });
    const chats = await prisma.chat.findMany({
      where: { emailAccount: { userId } },
      include: { messages: true },
    });
    expect(chats).toHaveLength(2);
    expect(chats.find((chat) => chat.id === chatId)).toMatchObject({
      emailAccountId,
      messages: [],
    });
    expect(
      chats.find((chat) => chat.emailAccountId === previousEmailAccountId)
        ?.messages,
    ).toHaveLength(1);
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
    const chatId = "teams-disconnect-test-dm";
    const source = await prisma.chat.create({
      include: { messages: true },
      data: {
        id: chatId,
        emailAccountId: `${userId}-${owner}`,
        messages: {
          create: {
            role: "user",
            parts: [{ type: "text", text: "Original message" }],
          },
        },
      },
    });
    expect(await disconnectTeamsAccounts({ ...sender, chatId })).toBe(2);
    const original = await prisma.chat.findFirstOrThrow({
      where: { emailAccountId: `${userId}-${owner}`, deletedAt: null },
      include: { messages: true },
    });
    expect(original.id).not.toBe(chatId);
    expect(original.messages).toMatchObject([
      { parts: [{ type: "text", text: "Original message" }] },
    ]);
    const freshChat = await prisma.chat.upsert({
      where: { id: chatId },
      create: { id: chatId, emailAccountId: `${userId}-second` },
      update: {},
      include: { messages: true },
    });
    expect(freshChat.emailAccountId).toBe(`${userId}-second`);
    expect(freshChat.messages).toEqual([]);
    // Extraction began before disconnect, but completes after the DM ID is reused.
    await saveExtractedChatMemories({
      emailAccountId: source.emailAccountId,
      chatId: source.id,
      sourceMessageId: source.messages[0].id,
      memories: [{ content: "Prefer short summaries" }],
    });
    expect(
      await prisma.chatMemory.findMany({
        where: { emailAccountId: source.emailAccountId },
        select: { chatId: true },
      }),
    ).toEqual([{ chatId: original.id }]);
    expect(await disconnectTeamsAccounts({ ...sender, chatId })).toBe(0);
    expect(
      await prisma.chat.findUnique({ where: { id: chatId } }),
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
