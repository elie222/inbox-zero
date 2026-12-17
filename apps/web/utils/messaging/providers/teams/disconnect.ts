import { MessagingProvider } from "@/generated/prisma/enums";
import { recordAdditionalWrite } from "@/utils/audit/prisma-extension";
import prisma from "@/utils/prisma";

export async function disconnectTeamsAccounts({
  teamsThreadId,
  teamId,
  providerUserId,
}: {
  teamsThreadId: string;
  teamId: string;
  providerUserId: string;
}) {
  const scope = { provider: MessagingProvider.TEAMS, teamId, providerUserId };
  const startedAt = Date.now();
  const [detached, result] = await prisma.$transaction([
    // The authenticated DM can still point at a previously unlinked mailbox.
    // Authorize against the sender's live links, independent of the chat owner.
    prisma.$executeRaw`
      UPDATE "Chat"
      SET "teamsThreadId" = NULL
      WHERE "teamsThreadId" = ${teamsThreadId}
        AND EXISTS (
          SELECT 1 FROM "MessagingChannel"
          WHERE "provider" = 'TEAMS' AND "teamId" = ${teamId}
            AND "providerUserId" = ${providerUserId} AND "isConnected"
          FOR UPDATE
        )
    `,
    prisma.messagingChannel.updateMany({
      where: { ...scope, isConnected: true },
      data: { isConnected: false },
    }),
    prisma.messagingRoute.deleteMany({
      where: { messagingChannel: { ...scope, isConnected: false } },
    }),
  ]);
  recordAdditionalWrite("Chat", "updateMany", startedAt, detached);
  return result.count;
}
