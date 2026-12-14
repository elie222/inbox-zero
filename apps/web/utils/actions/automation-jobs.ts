"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  saveAutomationJobBody,
  toggleAutomationJobBody,
  triggerTestCheckInBody,
} from "@/utils/actions/automation-jobs.validation";
import { SafeError } from "@/utils/error";
import { AutomationJobRunStatus } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import {
  getNextAutomationJobRunAt,
  validateAutomationCronExpression,
} from "@/utils/automation-jobs/cron";
import {
  DEFAULT_AUTOMATION_JOB_CRON,
  getDefaultAutomationJobName,
} from "@/utils/automation-jobs/defaults";
import {
  assertCanEnableAutomationJobs,
  createAutomationJob,
  automationChannelSelect,
  getAutomationMessagingChannel,
  prepareAutomationMessagingChannel,
} from "@/utils/actions/automation-jobs.helpers";
import { enqueueBackgroundJob } from "@/utils/queue/dispatch";
const AUTOMATION_JOBS_TOPIC = "automation-jobs-execute";

export const toggleAutomationJobAction = actionClient
  .metadata({ name: "toggleAutomationJob" })
  .inputSchema(toggleAutomationJobBody)
  .action(
    async ({
      ctx: { emailAccountId, userId, logger },
      parsedInput: { enabled },
    }) => {
      if (enabled) {
        await assertCanEnableAutomationJobs(userId);
      }

      const existingJob = await prisma.automationJob.findUnique({
        where: { emailAccountId },
        select: {
          id: true,
          cronExpression: true,
          messagingChannelId: true,
        },
      });

      if (!enabled) {
        if (existingJob) {
          await prisma.automationJob.update({
            where: { id: existingJob.id },
            data: { enabled: false },
          });
        }

        return;
      }

      if (existingJob) {
        const channel = await getAutomationMessagingChannel({
          emailAccountId,
          messagingChannelId: existingJob.messagingChannelId,
        });

        await prepareAutomationMessagingChannel({
          channel,
          logger,
        });

        await prisma.automationJob.update({
          where: { id: existingJob.id },
          data: {
            enabled: true,
            nextRunAt: getNextAutomationJobRunAt({
              cronExpression: existingJob.cronExpression,
              fromDate: new Date(),
            }),
          },
        });
        return;
      }

      await createAutomationJob({
        emailAccountId,
        cronExpression: DEFAULT_AUTOMATION_JOB_CRON,
        messagingChannelId: null,
        logger,
      });
    },
  );

export const saveAutomationJobAction = actionClient
  .metadata({ name: "saveAutomationJob" })
  .inputSchema(saveAutomationJobBody)
  .action(
    async ({
      ctx: { emailAccountId, userId, logger },
      parsedInput: {
        cronExpression,
        messagingChannelId,
        scheduledCheckInsTargetId,
        prompt,
      },
    }) => {
      await assertCanEnableAutomationJobs(userId);

      try {
        validateAutomationCronExpression(cronExpression);
      } catch {
        throw new SafeError("Invalid schedule");
      }

      const existingJob = await prisma.automationJob.findUnique({
        where: { emailAccountId },
        select: { id: true },
      });

      const normalizedPrompt = prompt?.trim() || null;
      if (existingJob) {
        const channel = await getAutomationMessagingChannel({
          emailAccountId,
          messagingChannelId,
        });
        await prepareAutomationMessagingChannel({
          channel,
          scheduledCheckInsTargetId,
          logger,
        });

        await prisma.automationJob.update({
          where: { id: existingJob.id },
          data: {
            enabled: true,
            name: getDefaultAutomationJobName(),
            cronExpression,
            prompt: normalizedPrompt,
            nextRunAt: getNextAutomationJobRunAt({
              cronExpression,
              fromDate: new Date(),
            }),
            messagingChannelId,
          },
        });
        return;
      }

      await createAutomationJob({
        emailAccountId,
        cronExpression,
        prompt: normalizedPrompt,
        messagingChannelId,
        scheduledCheckInsTargetId,
        logger,
      });
    },
  );

export const triggerTestCheckInAction = actionClient
  .metadata({ name: "triggerTestCheckIn" })
  .inputSchema(triggerTestCheckInBody)
  .action(async ({ ctx: { emailAccountId, userId, logger } }) => {
    await assertCanEnableAutomationJobs(userId);

    const job = await prisma.automationJob.findUnique({
      where: { emailAccountId },
      select: {
        id: true,
        enabled: true,
        messagingChannel: {
          select: automationChannelSelect,
        },
      },
    });

    if (!job) {
      throw new SafeError("No active check-in configured");
    }
    if (!job.enabled) {
      throw new SafeError("No active check-in configured");
    }

    const channel = job.messagingChannel;
    await prepareAutomationMessagingChannel({
      channel,
      logger,
    });

    const run = await prisma.automationJobRun.create({
      data: {
        automationJobId: job.id,
        status: AutomationJobRunStatus.PENDING,
        scheduledFor: new Date(),
      },
      select: { id: true },
    });

    await enqueueBackgroundJob({
      topic: AUTOMATION_JOBS_TOPIC,
      body: { automationJobRunId: run.id },
      qstash: {
        queueName: "automation-jobs",
        parallelism: 3,
        path: "/api/automation-jobs/execute",
      },
      logger,
    });
  });
