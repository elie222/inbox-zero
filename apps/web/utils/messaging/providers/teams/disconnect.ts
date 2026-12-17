import { MessagingProvider } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";

export async function disconnectTeamsAccounts({
  chatId,
  teamId,
  providerUserId,
}: {
  chatId: string;
  teamId: string;
  providerUserId: string;
}) {
  const scope = { provider: MessagingProvider.TEAMS, teamId, providerUserId };
  const [, result] = await prisma.$transaction([
    // Keep history with its original mailbox and free the DM identifier for a fresh chat.
    prisma.chat.updateMany({
      where: {
        id: chatId,
        emailAccount: {
          messagingChannels: { some: { ...scope, isConnected: true } },
        },
      },
      data: {
        id: `teams-archived-${crypto.randomUUID()}`,
        deletedAt: new Date(),
      },
    }),
    prisma.messagingChannel.updateMany({
      where: { ...scope, isConnected: true },
      data: { isConnected: false },
    }),
    prisma.messagingRoute.deleteMany({
      where: { messagingChannel: { ...scope, isConnected: false } },
    }),
  ]);
  return result.count;
}
