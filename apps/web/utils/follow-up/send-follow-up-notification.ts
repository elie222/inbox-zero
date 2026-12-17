import {
  Actions,
  Button,
  Card,
  CardText,
  LinkButton,
  type CardChild,
} from "chat";
import {
  MessagingProvider,
  MessagingRoutePurpose,
  type MessagingRouteTargetType,
  type ThreadTrackerType,
} from "@/generated/prisma/enums";
import { sendAutomationMessage } from "@/utils/automation-jobs/messaging";
import type { Logger } from "@/utils/logger";
import {
  resolveSlackRouteDestination,
  sendFollowUpReminderToSlack,
} from "@/utils/messaging/providers/slack/send";
import { getMessagingAdapterRegistry } from "@/utils/messaging/chat-sdk/adapters";
import {
  getMessagingRoute,
  getMessagingRouteWhere,
} from "@/utils/messaging/routes";
import { isMessagingChannelOperational } from "@/utils/messaging/channel-validity";
import prisma from "@/utils/prisma";
import { pluralize } from "@/utils/string";
import {
  getFollowUpCopy,
  normalizeFollowUpText,
  truncateSnippet,
} from "@/utils/follow-up/copy";
import { FOLLOW_UP_MARK_DONE_ACTION_ID } from "@/utils/follow-up/follow-up-actions";
import type { FollowUpNotificationDelivery } from "@/utils/follow-up/notification-deliveries";

const TELEGRAM_SNIPPET_MAX_CHARS = 3000;

export type FollowUpNotificationChannel = {
  id: string;
  provider: MessagingProvider;
  isConnected: boolean;
  accessToken: string | null;
  teamId: string | null;
  providerUserId: string | null;
  routes: Array<{
    purpose: MessagingRoutePurpose;
    targetType: MessagingRouteTargetType;
    targetId: string;
  }>;
};

type FollowUpNotificationContent = {
  subject: string;
  counterpartyName: string;
  counterpartyEmail: string;
  trackerType: ThreadTrackerType;
  daysSinceSent: number;
  snippet?: string;
  threadLink?: string;
  threadLinkLabel?: string;
  trackerId: string;
};

export async function getFollowUpNotificationChannels(
  emailAccountId: string,
): Promise<FollowUpNotificationChannel[]> {
  return prisma.messagingChannel.findMany({
    where: {
      emailAccountId,
      isConnected: true,
      ...getMessagingRouteWhere(MessagingRoutePurpose.FOLLOW_UPS),
    },
    select: {
      id: true,
      provider: true,
      isConnected: true,
      accessToken: true,
      teamId: true,
      providerUserId: true,
      routes: {
        select: { purpose: true, targetType: true, targetId: true },
      },
    },
  });
}

export async function sendFollowUpNotification({
  channels,
  logger,
  ...content
}: FollowUpNotificationContent & {
  channels: FollowUpNotificationChannel[];
  logger: Logger;
}): Promise<FollowUpNotificationDelivery[]> {
  const deliveryPromises: Promise<FollowUpNotificationDelivery | null>[] = [];

  for (const channel of channels) {
    const route = getMessagingRoute(
      channel.routes,
      MessagingRoutePurpose.FOLLOW_UPS,
    );
    if (!route) continue;
    if (!isMessagingChannelOperational(channel)) {
      logger.warn(
        "Skipping follow-up notification for invalid messaging channel",
        {
          messagingChannelId: channel.id,
          provider: channel.provider,
        },
      );
      continue;
    }

    switch (channel.provider) {
      case MessagingProvider.SLACK:
        if (!channel.accessToken) continue;
        deliveryPromises.push(
          sendFollowUpViaSlack({
            channelId: channel.id,
            accessToken: channel.accessToken,
            route,
            content,
            logger,
          }),
        );
        break;
      case MessagingProvider.TEAMS:
        deliveryPromises.push(
          sendFollowUpViaTeams({
            channel,
            route,
            text: formatFollowUpText(content),
            logger,
          }),
        );
        break;
      case MessagingProvider.TELEGRAM:
        deliveryPromises.push(
          sendFollowUpViaTelegram({
            channel,
            route,
            content,
            logger,
          }),
        );
        break;
    }
  }

  if (deliveryPromises.length === 0) return [];

  const results = await Promise.allSettled(deliveryPromises);
  const deliveries: FollowUpNotificationDelivery[] = [];
  for (const result of results) {
    if (result.status === "rejected") {
      logger.error("Follow-up delivery channel failed", {
        reason: result.reason,
      });
      continue;
    }

    if (result.value) deliveries.push(result.value);
  }

  return deliveries;
}

async function sendFollowUpViaSlack({
  channelId,
  accessToken,
  route,
  content,
  logger,
}: {
  channelId: string;
  accessToken: string;
  route: { targetId: string; targetType: MessagingRouteTargetType };
  content: FollowUpNotificationContent;
  logger: Logger;
}): Promise<FollowUpNotificationDelivery | null> {
  const destination = await resolveSlackRouteDestination({
    accessToken,
    route,
  });

  if (!destination) {
    logger.warn("No Slack destination resolved for follow-up notification");
    return null;
  }

  const messageId = await sendFollowUpReminderToSlack({
    accessToken,
    channelId: destination,
    ...content,
  });

  if (!messageId) return null;

  return {
    messagingChannelId: channelId,
    provider: MessagingProvider.SLACK,
    providerThreadId: destination,
    providerMessageId: messageId,
  };
}

async function sendFollowUpViaTeams({
  channel,
  route,
  text,
  logger,
}: {
  channel: FollowUpNotificationChannel;
  route: { targetId: string; targetType: MessagingRouteTargetType };
  text: string;
  logger: Logger;
}): Promise<FollowUpNotificationDelivery | null> {
  if (route.targetId !== channel.providerUserId) return null;

  // Reminder preparation can outlive the connection or its selected destination.
  const connected = await prisma.messagingChannel.findFirst({
    where: {
      id: channel.id,
      provider: MessagingProvider.TEAMS,
      providerUserId: channel.providerUserId,
      isConnected: true,
      routes: {
        some: {
          purpose: MessagingRoutePurpose.FOLLOW_UPS,
          targetType: route.targetType,
          targetId: route.targetId,
        },
      },
    },
    select: { id: true },
  });
  if (!connected) return null;

  const response = await sendAutomationMessage({
    channel,
    route,
    text,
    logger,
  });

  if (!response.channelId || !response.messageId) return null;

  return {
    messagingChannelId: channel.id,
    provider: channel.provider,
    providerThreadId: response.channelId,
    providerMessageId: response.messageId,
  };
}

async function sendFollowUpViaTelegram({
  channel,
  route,
  content,
  logger,
}: {
  channel: FollowUpNotificationChannel;
  route: { targetId: string; targetType: MessagingRouteTargetType };
  content: FollowUpNotificationContent;
  logger: Logger;
}): Promise<FollowUpNotificationDelivery | null> {
  const destination =
    route.targetId || channel.teamId || channel.providerUserId;

  if (!destination) {
    logger.warn("No Telegram destination resolved for follow-up notification");
    return null;
  }

  const telegramAdapter = getMessagingAdapterRegistry().typedAdapters.telegram;
  if (!telegramAdapter) {
    throw new Error("Telegram adapter is not configured");
  }

  const threadId = await telegramAdapter.openDM(destination);
  const response = await telegramAdapter.postMessage(
    threadId,
    buildTelegramFollowUpCard(content),
  );

  if (!response.id) return null;

  return {
    messagingChannelId: channel.id,
    provider: MessagingProvider.TELEGRAM,
    providerThreadId: threadId,
    providerMessageId: response.id,
  };
}

function formatFollowUpText({
  subject,
  counterpartyName,
  counterpartyEmail,
  trackerType,
  daysSinceSent,
  snippet,
  threadLink,
}: FollowUpNotificationContent): string {
  const { directionLine, counterpartyPrefix, emoji } =
    getFollowUpCopy(trackerType);

  const lines = [
    `${emoji} Follow-up nudge — ${directionLine}`,
    normalizeFollowUpText(subject),
    `${counterpartyPrefix} ${normalizeFollowUpText(counterpartyName)} <${counterpartyEmail}> · ${daysSinceSent} ${pluralize(daysSinceSent, "day")} ago`,
  ];

  const formattedSnippet = snippet ? formatQuotedSnippet(snippet) : "";
  if (formattedSnippet) lines.push(formattedSnippet);
  if (threadLink) lines.push(`Open: ${threadLink}`);

  return lines.join("\n");
}

function buildTelegramFollowUpCard({
  subject,
  counterpartyName,
  counterpartyEmail,
  trackerType,
  daysSinceSent,
  snippet,
  threadLink,
  threadLinkLabel,
  trackerId,
}: FollowUpNotificationContent) {
  const { directionLine, counterpartyPrefix, snippetLabel, emoji } =
    getFollowUpCopy(trackerType);
  const children: CardChild[] = [
    CardText(
      [
        directionLine,
        normalizeFollowUpText(subject),
        `${counterpartyPrefix} ${normalizeFollowUpText(counterpartyName)} <${counterpartyEmail}> · ${daysSinceSent} ${pluralize(daysSinceSent, "day")} ago`,
      ].join("\n\n"),
    ),
  ];

  const formattedSnippet = snippet
    ? formatQuotedSnippet(snippet, TELEGRAM_SNIPPET_MAX_CHARS)
    : "";

  if (formattedSnippet) {
    children.push(CardText(`${snippetLabel}:\n${formattedSnippet}`));
  }

  children.push(
    Actions([
      ...(threadLink
        ? [
            LinkButton({
              label: threadLinkLabel ?? "Open email",
              url: threadLink,
            }),
          ]
        : []),
      Button({
        id: FOLLOW_UP_MARK_DONE_ACTION_ID,
        label: "Mark done",
        value: trackerId,
      }),
    ]),
  );

  return Card({
    title: `${emoji} Follow-up nudge`,
    children,
  });
}

function formatQuotedSnippet(snippet: string, maxChars?: number): string {
  return truncateSnippet(snippet, maxChars)
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}
