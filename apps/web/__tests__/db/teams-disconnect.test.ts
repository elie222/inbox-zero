import { afterAll, beforeEach, describe, expect, it } from "vitest";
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

  it("stops delivery for every linked mailbox while preserving other identities and providers", async () => {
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
    expect(await disconnectTeamsAccounts(sender)).toBe(2);
    expect(await disconnectTeamsAccounts(sender)).toBe(0);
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
