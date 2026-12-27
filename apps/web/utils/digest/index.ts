import { getDigestCollectionSchedule } from "./collection-schedule";
import type { Logger } from "@/utils/logger";
import type { DigestBody } from "@/app/api/ai/digest/validation";
import type { ParsedMessage } from "@/utils/types";
import type { EmailForAction } from "@/utils/ai/types";
import { enqueueBackgroundJob } from "@/utils/queue/dispatch";
import { emailToContentForAI } from "@/utils/ai/content-sanitizer";

const AI_DIGEST_TOPIC = "ai-digest";

export async function enqueueDigestItem({
  email,
  emailAccountId,
  actionId,
  actionCreatedAt,
  logger,
}: {
  email: ParsedMessage | EmailForAction;
  emailAccountId: string;
  actionId: string;
  actionCreatedAt: Date;
  logger: Logger;
}) {
  let schedule: Awaited<ReturnType<typeof getDigestCollectionSchedule>>;
  try {
    schedule = await getDigestCollectionSchedule(emailAccountId);
  } catch (error) {
    logger.error("Failed to read digest schedule", { error });
    return { success: false, errorCode: "DIGEST_SCHEDULE_LOOKUP_FAILED" };
  }
  if (!schedule || actionCreatedAt <= schedule.createdAt) {
    return { skipped: true };
  }

  try {
    await enqueueBackgroundJob<DigestBody>({
      topic: AI_DIGEST_TOPIC,
      body: {
        emailAccountId,
        actionId,
        scheduleId: schedule.id,
        message: {
          id: email.id,
          threadId: email.threadId,
          from: email.headers.from,
          to: email.headers.to || "",
          subject: email.headers.subject,
          content: emailToContentForAI(email),
        },
      },
      qstash: {
        queueName: "digest-item-summarize",
        parallelism: 3,
        path: "/api/ai/digest",
      },
      logger,
    });
  } catch (error) {
    logger.error("Failed to enqueue digest item", { error });
    return { success: false, errorCode: "DIGEST_ENQUEUE_FAILED" };
  }
}
