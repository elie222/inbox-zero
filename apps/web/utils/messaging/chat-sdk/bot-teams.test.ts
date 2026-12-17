import { Chat, type Message, type Thread } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { getMessagingChatSdkBot } from "@/utils/messaging/chat-sdk/bot";
import { consumeMessagingLinkCode } from "@/utils/messaging/chat-sdk/link-code-consume";

vi.mock("@/utils/prisma");
vi.mock("@/utils/ai/assistant/chat", () => ({
  aiProcessAssistantChat: vi.fn(),
}));
vi.mock("@/utils/ai/assistant/compact", () => ({ extractMemories: vi.fn() }));
vi.mock("@/utils/user/get", () => ({ getEmailAccountWithAi: vi.fn() }));
vi.mock("@/utils/messaging/chat-sdk/link-code-consume");
vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_BASE_URL: "https://example.com",
    NEXT_PUBLIC_SUPPORT_EMAIL: "support@example.com",
  },
}));
vi.mock("@/utils/messaging/chat-sdk/adapters", () => ({
  getMessagingAdapterRegistry: () => ({ adapters: {}, typedAdapters: {} }),
}));

let receive: Parameters<Chat["onSubscribedMessage"]>[0];
const scope = {
  provider: "TEAMS",
  teamId: "tenant-a",
  providerUserId: "sender",
  isConnected: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  global.inboxZeroMessagingChatSdk = undefined;
  const spy = vi.spyOn(Chat.prototype, "onSubscribedMessage");
  getMessagingChatSdkBot();
  receive = spy.mock.calls[0][0];
  prisma.messagingChannel.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  global.inboxZeroMessagingChatSdk = undefined;
});

describe("Teams personal commands", () => {
  it("offers plain help and connection instructions even before linking", async () => {
    expect(await send(" Help ")).toContain("disconnect");
    expect(await send("connect")).toContain("connect <code>");
    expect(consumeMessagingLinkCode).not.toHaveBeenCalled();
    expect(prisma.messagingChannel.findMany).not.toHaveBeenCalled();
  });

  it("preserves case in the one-time code", async () => {
    vi.mocked(consumeMessagingLinkCode).mockResolvedValueOnce(null);
    expect(await send("connect aB.c-D")).toContain("invalid or expired");
    expect(consumeMessagingLinkCode).toHaveBeenCalledWith({
      provider: "TEAMS",
      code: "aB.c-D",
    });
  });

  it("lists and selects only the sender's accounts", async () => {
    prisma.messagingChannel.findMany.mockResolvedValue(
      ["a", "b"].map((id) => ({
        emailAccountId: id,
        emailAccount: { email: `${id}@example.com` },
      })) as never,
    );
    expect(await send("switch")).toContain("switch <number>");
    prisma.chat.findUnique.mockResolvedValueOnce({
      emailAccountId: "a",
    } as never);
    prisma.$transaction.mockResolvedValueOnce([
      {},
      { id: "teams-teams-dm", emailAccountId: "b" },
    ]);
    expect(await send("switch 2")).toContain("Switched to b@example.com");
    expect(prisma.chat.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "teams-teams-dm", emailAccountId: "a" },
        data: { id: expect.stringMatching(/^teams-archived-/) },
      }),
    );
    expect(prisma.chat.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { id: "teams-teams-dm", emailAccountId: "b" },
      }),
    );
    expect(prisma.messagingChannel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: scope }),
    );
  });

  it("explains the scope before disconnecting", async () => {
    expect(await send("disconnect")).toContain("disconnect confirm");
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("revokes all and only this sender's tenant links and routes atomically", async () => {
    prisma.$executeRaw.mockResolvedValueOnce(1);
    prisma.messagingChannel.updateMany.mockResolvedValueOnce({ count: 2 });
    prisma.messagingRoute.deleteMany.mockResolvedValueOnce({ count: 3 });
    prisma.$transaction.mockResolvedValueOnce([1, { count: 2 }, { count: 3 }]);
    expect(await send("disconnect confirm")).toContain("Disconnected");
    expect(prisma.$executeRaw).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/^teams-archived-/),
      "teams-teams-dm",
      scope.teamId,
      scope.providerUserId,
    );
    expect(prisma.messagingChannel.updateMany).toHaveBeenCalledWith({
      where: scope,
      data: { isConnected: false },
    });
    expect(prisma.messagingRoute.deleteMany).toHaveBeenCalledWith({
      where: { messagingChannel: { ...scope, isConnected: false } },
    });
    expect(prisma.$transaction).toHaveBeenCalledExactlyOnceWith([
      prisma.$executeRaw.mock.results[0].value,
      prisma.messagingChannel.updateMany.mock.results[0].value,
      prisma.messagingRoute.deleteMany.mock.results[0].value,
    ]);
  });

  it("offers setup on repeated disconnect without revealing accounts", async () => {
    prisma.$transaction.mockResolvedValueOnce([0, { count: 0 }, { count: 0 }]);
    expect(await send("disconnect confirm")).toContain("connect <code>");
    expect(prisma.messagingChannel.findMany).not.toHaveBeenCalled();
  });

  it("never falls back to another tenant after disconnect", async () => {
    expect(await send("Hello")).toContain("connect <code>");
    expect(prisma.messagingChannel.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.messagingChannel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: scope }),
    );
  });

  it.each([
    { isDM: false },
    { userId: " " },
    { tenant: "" },
    { provider: "telegram" },
  ])("does not disconnect outside an identified Teams DM %j", async (options) => {
    await send("disconnect confirm", options);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.messagingChannel.updateMany).not.toHaveBeenCalled();
    expect(prisma.messagingRoute.deleteMany).not.toHaveBeenCalled();
  });
});

async function send(
  text: string,
  {
    isDM = true,
    userId = "sender",
    tenant = "tenant-a",
    provider = "teams",
  }: {
    isDM?: boolean;
    userId?: string;
    tenant?: string;
    provider?: string;
  } = {},
) {
  const post = vi.fn().mockResolvedValue({ id: "response" });
  await receive(
    {
      id: `${provider}:dm`,
      isDM,
      adapter: { name: provider },
      post,
    } as unknown as Thread,
    {
      text,
      author: { userId },
      attachments: [],
      raw: { channelData: { tenant: { id: tenant } }, chat: { id: 1 } },
    } as unknown as Message,
  );
  return JSON.stringify(post.mock.calls);
}
