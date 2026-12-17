import { MessagingProvider } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";

export async function disconnectTeamsAccounts({
  teamId,
  providerUserId,
}: {
  teamId: string;
  providerUserId: string;
}) {
  const scope = { provider: MessagingProvider.TEAMS, teamId, providerUserId };
  const [result] = await prisma.$transaction([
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
