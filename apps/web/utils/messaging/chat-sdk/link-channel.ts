import {
  MessagingRoutePurpose,
  MessagingRouteTargetType,
} from "@/generated/prisma/enums";
import type { LinkableMessagingProvider } from "@/utils/messaging/chat-sdk/link-code";
import prisma from "@/utils/prisma";

export function linkDirectMessageChannel({
  provider,
  emailAccountId,
  teamId,
  teamName,
  providerUserId,
}: {
  provider: LinkableMessagingProvider;
  emailAccountId: string;
  teamId: string;
  teamName: string | null;
  providerUserId: string;
}) {
  const key = { emailAccountId, provider, teamId };
  const connection = { teamName, providerUserId, isConnected: true };
  const destination = {
    targetType: MessagingRouteTargetType.DIRECT_MESSAGE,
    targetId: provider === "TEAMS" ? providerUserId : teamId,
  };
  const rules = {
    purpose: MessagingRoutePurpose.RULE_NOTIFICATIONS,
    ...destination,
  };

  // The same mailbox and tenant can be relinked by a different Teams user.
  // Move enabled destinations in the same write as the connection.
  return prisma.messagingChannel.upsert({
    where: { emailAccountId_provider_teamId: key },
    create: { ...key, ...connection, routes: { create: rules } },
    update: {
      ...connection,
      routes: {
        updateMany: {
          where: provider === "TEAMS" ? {} : { purpose: rules.purpose },
          data: destination,
        },
        createMany: { data: [rules], skipDuplicates: true },
      },
    },
    select: { id: true },
  });
}
