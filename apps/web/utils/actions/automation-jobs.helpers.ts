import { isNotFoundError } from "@/utils/prisma-helpers";
import { SafeError } from "@/utils/error";
import { createScopedLogger, type Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { isActivePremium } from "@/utils/premium";
import { getUserPremium } from "@/utils/user/get";
import {
  MessagingProvider,
  MessagingRoutePurpose,
} from "@/generated/prisma/enums";
import { getNextAutomationJobRunAt } from "@/utils/automation-jobs/cron";
import { getDefaultAutomationJobName } from "@/utils/automation-jobs/defaults";
import { ensureScheduledCheckInsRoute } from "@/utils/automation-jobs/destination";
import { isMessagingChannelOperational } from "@/utils/messaging/channel-validity";
import { upsertSlackRoute } from "@/utils/messaging/slack-routes";
import {
  isSupportedAutomationMessagingProvider,
  SUPPORTED_AUTOMATION_MESSAGING_PROVIDERS,
} from "@/utils/automation-jobs/messaging-channel";

export async function canEnableAutomationJobs(userId: string) {
  const premium = await getUserPremium({ userId });
  return isActivePremium(premium);
}

export async function assertCanEnableAutomationJobs(userId: string) {
  if (!(await canEnableAutomationJobs(userId))) {
    throw new SafeError("Premium is required for scheduled check-ins");
  }
}

export async function createAutomationJob({
  emailAccountId,
  cronExpression,
  messagingChannelId,
  scheduledCheckInsTargetId,
  prompt,
  logger,
}: {
  emailAccountId: string;
  cronExpression: string;
  // Null selects the most recently updated operational channel.
  messagingChannelId: string | null;
  scheduledCheckInsTargetId?: string | null;
  prompt?: string | null;
  logger?: Logger;
}) {
  const automationLogger =
    logger ?? createScopedLogger("automation-job-actions");
  const channel =
    messagingChannelId === null
      ? await getDefaultMessagingChannel(emailAccountId)
      : await getAutomationMessagingChannel({
          emailAccountId,
          messagingChannelId,
        });
  await prepareAutomationMessagingChannel({
    channel,
    scheduledCheckInsTargetId,
    logger: automationLogger,
  });

  const nextRunAt = getNextAutomationJobRunAt({
    cronExpression,
    fromDate: new Date(),
  });

  try {
    return await prisma.automationJob.create({
      data: {
        enabled: true,
        name: getDefaultAutomationJobName(),
        cronExpression,
        prompt: prompt ?? null,
        nextRunAt,
        messagingChannel: {
          connect: {
            id_emailAccountId: { id: channel.id, emailAccountId },
            isConnected: true,
          },
        },
      },
    });
  } catch (error) {
    if (isNotFoundError(error))
      throw new SafeError("Messaging channel is not connected");
    throw error;
  }
}

export const automationChannelSelect = {
  id: true,
  provider: true,
  isConnected: true,
  accessToken: true,
  providerUserId: true,
  botUserId: true,
  teamId: true,
  routes: {
    select: {
      purpose: true,
      targetType: true,
      targetId: true,
    },
  },
} as const;

export async function getAutomationMessagingChannel({
  emailAccountId,
  messagingChannelId,
}: {
  emailAccountId: string;
  messagingChannelId: string;
}) {
  const channel = await prisma.messagingChannel.findUnique({
    where: {
      id_emailAccountId: {
        id: messagingChannelId,
        emailAccountId,
      },
    },
    select: automationChannelSelect,
  });
  if (!channel) throw new SafeError("Messaging channel not found");
  return channel;
}

export async function prepareAutomationMessagingChannel({
  channel,
  scheduledCheckInsTargetId,
  logger,
}: {
  channel: AutomationMessagingChannel;
  scheduledCheckInsTargetId?: string | null;
  logger: Logger;
}) {
  if (!isSupportedAutomationMessagingProvider(channel.provider)) {
    throw new SafeError("Messaging provider is not supported");
  }
  if (!isMessagingChannelOperational(channel)) {
    throw new SafeError("Messaging channel is not connected");
  }

  if (
    channel.provider === MessagingProvider.SLACK &&
    scheduledCheckInsTargetId
  ) {
    await upsertSlackRoute({
      messagingChannelId: channel.id,
      purpose: MessagingRoutePurpose.SCHEDULED_CHECK_INS,
      targetId: scheduledCheckInsTargetId,
      accessToken: channel.accessToken,
      providerUserId: channel.providerUserId,
      botUserId: channel.botUserId,
      logger,
    });

    return;
  }

  const route = await ensureScheduledCheckInsRoute({
    channel,
    routes: channel.routes,
  });
  if (!route) throw new SafeError("Select a messaging destination first");
}

type AutomationMessagingChannel = NonNullable<
  Awaited<ReturnType<typeof getAutomationMessagingChannel>>
>;

async function getDefaultMessagingChannel(emailAccountId: string) {
  const channels = await prisma.messagingChannel.findMany({
    where: {
      emailAccountId,
      isConnected: true,
      provider: {
        in: SUPPORTED_AUTOMATION_MESSAGING_PROVIDERS,
      },
    },
    select: automationChannelSelect,
    orderBy: { updatedAt: "desc" },
  });

  const channel = channels.find((candidate) =>
    isMessagingChannelOperational(candidate),
  );

  if (!channel) {
    throw new SafeError(
      "Connect a supported messaging channel before enabling proactive updates",
    );
  }

  return channel;
}
