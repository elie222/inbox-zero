import { createHash } from "node:crypto";
import { mapWithConcurrency } from "@/utils/async";
import type { z } from "zod";
import { Prisma, type ScheduledEmail } from "@/generated/prisma/client";
import type { ScheduledEmailStatus } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import { isDuplicateError } from "@/utils/prisma-helpers";
import { SafeError } from "@/utils/error";
import { scheduleEmailBody } from "@/utils/actions/scheduled-email.validation";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { isSameEmailAddress } from "@/utils/email";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import { classifyEmailAccountProviderIssue } from "@/utils/email/provider-health";
import { isThreadNotFoundError } from "@/utils/email/thread-not-found";
import { publishToQstashAt } from "@/utils/upstash";
import {
  findRecipientReply,
  getScheduledRecipients,
  markCancelledByReply,
} from "@/utils/scheduled-email/cancel-on-reply";

const LEASE_MS = 5 * 60 * 1000;
const HELD_EMAIL_EXECUTE_PATH = "/api/scheduled-emails/execute";
/**
 * How long past its send time a cancel-on-reply email keeps waiting for the
 * reply check to succeed before it fails and asks the user to retry.
 */
export const REPLY_CHECK_RETRY_WINDOW_MS = 30 * 60 * 1000;
/** How long a send cancelled by a reply stays in the Scheduled list. */
export const CANCELLED_BY_REPLY_VISIBLE_MS = 7 * 24 * 60 * 60 * 1000;

const UPCOMING_STATUSES: ScheduledEmailStatus[] = [
  "PENDING",
  "PROCESSING",
  "BLOCKED_AUTH",
  "FAILED",
  "UNCERTAIN",
];

type UpcomingScheduledEmail = {
  id: string;
  status: ScheduledEmailStatus;
  sendAt: Date;
  threadId: string | null;
  error: string | null;
  to: string | null;
  subject: string | null;
  draftMessageIds: string[];
  cancelOnReply: boolean;
  cancelledByReplyAt: Date | null;
};

/**
 * Reads recipient and subject out of the payload JSON instead of selecting it:
 * a scheduled send carries its body, and older ones their attachments, which
 * run to megabytes. Sends a recipient's reply cancelled stay listed for a week
 * so the user sees why they did not go out.
 */
export async function listUpcomingScheduledEmails(
  emailAccountId: string,
  now = new Date(),
) {
  const cancelledSince = new Date(
    now.getTime() - CANCELLED_BY_REPLY_VISIBLE_MS,
  );
  const scheduledEmails = await prisma.$queryRaw<UpcomingScheduledEmail[]>`
    SELECT
      "id",
      "status",
      "sendAt",
      "threadId",
      "error",
      "payload" -> 'email' ->> 'to' AS "to",
      "payload" -> 'email' ->> 'subject' AS "subject",
      "draftMessageIds",
      "cancelOnReply",
      "cancelledByReplyAt"
    FROM "ScheduledEmail"
    WHERE "emailAccountId" = ${emailAccountId}
      AND NOT "heldForUndo"
      AND (
        "status"::text IN (${Prisma.join(UPCOMING_STATUSES)})
        OR ("status" = 'CANCELLED' AND "cancelledByReplyAt" >= ${cancelledSince})
      )
    ORDER BY "sendAt" ASC
    LIMIT 200
  `;
  return { scheduledEmails };
}

export async function scheduleEmail(
  emailAccountId: string,
  input: z.infer<typeof scheduleEmailBody>,
  now = new Date(),
) {
  const payloadHash = hashPayload(input);
  const existing = await findScheduledEmail(
    emailAccountId,
    input.clientMutationId,
  );
  if (existing) {
    assertReusableRequest(existing, payloadHash);
    return existing;
  }
  const sendAt = input.sendAt ? new Date(input.sendAt) : now;
  const remindAt = input.remindAt ? new Date(input.remindAt) : null;
  if (input.sendAt && sendAt <= now)
    throw new SafeError("Choose a future send time.");
  if (remindAt && remindAt <= sendAt)
    throw new SafeError("The reminder must be after the send time.");
  if (
    input.email.replyToEmail &&
    input.email.replyToEmail.threadId !== input.threadId
  )
    throw new SafeError("The reply belongs to a different conversation.");
  if (input.cancelOnReply && !input.threadId)
    throw new SafeError(
      "Cancel if they reply first works on replies only: a new email has no conversation to watch.",
    );
  if (input.cancelOnReply && !input.sendAt)
    throw new SafeError(
      "Cancel if they reply first needs a send time in the future.",
    );
  try {
    return await prisma.scheduledEmail.create({
      data: {
        emailAccountId,
        clientMutationId: input.clientMutationId,
        payloadHash,
        payload: input,
        draftMessageIds: input.draftMessageIds ?? [],
        threadId: input.threadId,
        sendAt,
        remindAt,
        reminderStatus: remindAt ? "PENDING" : "NONE",
        cancelOnReply: Boolean(input.cancelOnReply),
      },
    });
  } catch (error) {
    if (!isDuplicateError(error)) throw error;
    const duplicate = await prisma.scheduledEmail.findUniqueOrThrow({
      where: {
        emailAccountId_clientMutationId: {
          emailAccountId,
          clientMutationId: input.clientMutationId,
        },
      },
    });
    assertReusableRequest(duplicate, payloadHash);
    return duplicate;
  }
}

/**
 * Holds a just-sent email on the server for its undo window, so it still goes
 * out if the client that sent it goes away. Repeats return the same hold.
 */
export async function holdEmailForUndo({
  emailAccountId,
  input,
  sendAt,
  logger,
}: {
  emailAccountId: string;
  input: z.infer<typeof scheduleEmailBody>;
  sendAt: Date;
  logger: Logger;
}) {
  const existing = await findScheduledEmail(
    emailAccountId,
    input.clientMutationId,
  );
  if (existing) {
    if (existing.status !== "CANCELLED")
      assertReusableRequest(existing, hashPayload(input));
    return existing;
  }
  let row: ScheduledEmail;
  try {
    row = await prisma.scheduledEmail.create({
      data: {
        emailAccountId,
        clientMutationId: input.clientMutationId,
        payloadHash: hashPayload(input),
        payload: input,
        threadId: input.threadId,
        sendAt,
        heldForUndo: true,
      },
    });
  } catch (error) {
    if (!isDuplicateError(error)) throw error;
    const duplicate = await prisma.scheduledEmail.findUniqueOrThrow({
      where: {
        emailAccountId_clientMutationId: {
          emailAccountId,
          clientMutationId: input.clientMutationId,
        },
      },
    });
    if (duplicate.status !== "CANCELLED")
      assertReusableRequest(duplicate, hashPayload(input));
    return duplicate;
  }
  if (row.status === "CANCELLED") return row;
  try {
    await publishToQstashAt({
      path: HELD_EMAIL_EXECUTE_PATH,
      body: { scheduledEmailId: row.id },
      notBefore: row.sendAt,
      deduplicationId: `held-email-${row.id}`,
    });
  } catch (error) {
    logger.error("Could not schedule held email delivery; cron will send it", {
      error,
      scheduledEmailId: row.id,
    });
  }
  return row;
}

/** Sends a held email once its undo window is over. */
export async function releaseHeldEmail(
  row: ScheduledEmail,
  logger: Logger,
  now = new Date(),
) {
  // A user-scheduled email keeps its own time and explicit retry.
  if (!row.heldForUndo) return row;
  if (row.status === "BLOCKED_AUTH") {
    // The client asked again, so the account may be reconnected by now.
    await prisma.scheduledEmail.updateMany({
      where: { id: row.id, status: "BLOCKED_AUTH" },
      data: {
        status: "PENDING",
        sendAt: now,
        processingStartedAt: null,
        error: null,
      },
    });
  } else if (row.status !== "PENDING" || row.sendAt > now) {
    return row;
  }
  await processScheduledEmail(row.id, logger, now);
  return prisma.scheduledEmail.findUniqueOrThrow({ where: { id: row.id } });
}

/**
 * Stops a held email unless it has started sending. Undo can reach the server
 * before the send does, so an unknown email is recorded as cancelled and
 * never held afterwards.
 */
export async function cancelHeldEmail(
  emailAccountId: string,
  clientMutationId: string,
): Promise<"cancelled" | "too_late"> {
  const cancelled = await prisma.scheduledEmail.updateMany({
    where: {
      emailAccountId,
      clientMutationId,
      heldForUndo: true,
      status: { in: ["PENDING", "BLOCKED_AUTH"] },
    },
    data: { status: "CANCELLED", error: null, payload: {} },
  });
  if (cancelled.count) return "cancelled";
  const existing = await findScheduledEmail(emailAccountId, clientMutationId);
  if (existing) {
    return existing.heldForUndo && existing.status === "CANCELLED"
      ? "cancelled"
      : "too_late";
  }
  try {
    await prisma.scheduledEmail.create({
      data: {
        emailAccountId,
        clientMutationId,
        payloadHash: "",
        payload: {},
        threadId: null,
        sendAt: new Date(),
        status: "CANCELLED",
        heldForUndo: true,
      },
    });
    return "cancelled";
  } catch (error) {
    if (!isDuplicateError(error)) throw error;
    return cancelHeldEmail(emailAccountId, clientMutationId);
  }
}

export function findScheduledEmail(
  emailAccountId: string,
  clientMutationId: string,
) {
  return prisma.scheduledEmail.findUnique({
    where: {
      emailAccountId_clientMutationId: { emailAccountId, clientMutationId },
    },
  });
}

export async function cancelScheduledEmail(emailAccountId: string, id: string) {
  const result = await prisma.scheduledEmail.updateMany({
    where: {
      id,
      emailAccountId,
      status: { in: ["PENDING", "BLOCKED_AUTH", "FAILED"] },
    },
    data: { status: "CANCELLED", reminderStatus: "CANCELLED", error: null },
  });
  if (result.count) return;
  const existing = await prisma.scheduledEmail.findUnique({
    where: { id, emailAccountId },
    select: { status: true },
  });
  if (existing?.status !== "CANCELLED")
    throw new SafeError(
      "This email has started sending or is no longer scheduled.",
    );
}

export async function cancelEmailReminder(emailAccountId: string, id: string) {
  const result = await prisma.scheduledEmail.updateMany({
    where: { id, emailAccountId, reminderStatus: "PENDING" },
    data: { reminderStatus: "CANCELLED" },
  });
  if (!result.count)
    throw new SafeError(
      "This reminder has already started or is no longer pending.",
    );
}

export async function retryScheduledEmail(
  emailAccountId: string,
  id: string,
  now = new Date(),
) {
  const row = await prisma.scheduledEmail.findUnique({
    where: { id, emailAccountId },
  });
  if (!row || (row.status !== "FAILED" && row.status !== "BLOCKED_AUTH"))
    throw new SafeError("This email cannot be retried safely.");
  const operation = await prisma.emailSendOperation.findUnique({
    where: {
      emailAccountId_clientMutationId: {
        emailAccountId,
        clientMutationId: row.clientMutationId,
      },
    },
    select: { id: true },
  });
  if (operation)
    throw new SafeError(
      "This email cannot be retried safely. Check Sent before sending again.",
    );
  const result = await prisma.scheduledEmail.updateMany({
    where: { id, emailAccountId, updatedAt: row.updatedAt, status: row.status },
    data: {
      status: "PENDING",
      sendAt: now,
      executionQueuedAt: null,
      processingStartedAt: null,
      error: null,
    },
  });
  if (!result.count)
    throw new SafeError("This email cannot be retried safely.");
}

export async function processScheduledEmail(
  id: string,
  logger: Logger,
  now = new Date(),
) {
  const row = await prisma.scheduledEmail.findUnique({ where: { id } });
  if (!row || row.sendAt > now) return;
  const claim = await prisma.scheduledEmail.updateMany({
    where: {
      id,
      updatedAt: row.updatedAt,
      OR: [
        { status: "PENDING" },
        {
          status: "PROCESSING",
          processingStartedAt: { lte: new Date(now.getTime() - LEASE_MS) },
        },
      ],
    },
    data: {
      status: "PROCESSING",
      processingStartedAt: now,
      executionQueuedAt: row.executionQueuedAt ?? now,
    },
  });
  if (!claim.count) return;
  const claimedWhere = {
    id,
    status: "PROCESSING" as const,
    processingStartedAt: now,
  };
  try {
    const input = scheduleEmailBody.parse(row.payload);
    const account = await prisma.emailAccount.findUniqueOrThrow({
      where: { id: row.emailAccountId },
      include: { account: true },
    });
    const getEmailProvider = () =>
      createEmailProvider({
        emailAccountId: row.emailAccountId,
        provider: account.account.provider,
        logger,
      });
    if (row.cancelOnReply && row.threadId) {
      // The reply check is for an email that has not gone out. Every send
      // records its operation before it reaches the provider, so once one
      // exists (a row reclaimed after a delayed or interrupted send) a reply
      // may answer the email that went out: the durable send below reconciles
      // the operation instead of cancelling.
      if (await findSendOperation(row)) {
        logger.info("Skipping the reply check: this send already started");
      } else {
        const replied = await checkReplyBeforeSend({
          row,
          ownerEmail: account.email,
          providerName: account.account.provider,
          getEmailProvider,
          claimedWhere,
          logger,
          now,
        });
        if (replied !== "send") return;
      }
    }
    const outcome = await executeDurableEmailSend({
      heldForUndo: row.heldForUndo,
      logger,
      emailAccountId: row.emailAccountId,
      provider: account.account.provider,
      getEmailProvider,
      input: {
        mutationId: row.clientMutationId,
        threadId: row.threadId,
        messageIds: input.messageIds,
        email: input.email,
        queuedAt: (row.executionQueuedAt ?? now).getTime(),
      },
    });
    if (outcome.status === "applied" || outcome.status === "already_applied") {
      const sentOperation = await prisma.emailSendOperation.findUniqueOrThrow({
        where: {
          emailAccountId_clientMutationId: {
            emailAccountId: row.emailAccountId,
            clientMutationId: row.clientMutationId,
          },
        },
        select: { processingStartedAt: true },
      });
      await prisma.scheduledEmail.updateMany({
        where: claimedWhere,
        data: {
          status: "SENT",
          sentAt: sentOperation.processingStartedAt,
          // The reminder needs the thread the send actually landed in.
          threadId: row.threadId ?? getSentThreadId(outcome.result),
          error: null,
          // Nothing lists a sent undo hold, so its body and files can go.
          ...(row.heldForUndo ? { payload: {} } : {}),
        },
      });
    } else if (outcome.status === "retry") {
      // A durable worker may still be sending. Only absent operations are known unsent.
      if (await findSendOperation(row)) return;
      await prisma.scheduledEmail.updateMany({
        where: claimedWhere,
        data: {
          status: "PENDING",
          sendAt: new Date(now.getTime() + 60_000),
          error: "Delivery delayed. Retrying shortly.",
        },
      });
    } else {
      await prisma.scheduledEmail.updateMany({
        where: claimedWhere,
        data: {
          status:
            outcome.status === "blocked_auth"
              ? "BLOCKED_AUTH"
              : outcome.status === "uncertain"
                ? "UNCERTAIN"
                : "FAILED",
          error:
            outcome.status === "blocked_auth"
              ? "Reconnect your email account to send this reply."
              : outcome.status === "uncertain"
                ? "This email may have been sent. Check Sent before sending again."
                : outcome.error,
        },
      });
    }
  } catch (error) {
    // Keep the lease: the durable operation may have sent before a DB failure.
    // A later cron reconciles the same immutable operation, never a new send.
    logger.error("Scheduled email execution failed", {
      error,
      scheduledEmailId: id,
    });
  }
}

function findSendOperation(
  row: Pick<ScheduledEmail, "emailAccountId" | "clientMutationId">,
) {
  return prisma.emailSendOperation.findUnique({
    where: {
      emailAccountId_clientMutationId: {
        emailAccountId: row.emailAccountId,
        clientMutationId: row.clientMutationId,
      },
    },
    select: { id: true },
  });
}

/**
 * What a failed reply check does to the row. A lost connection blocks it
 * until the user reconnects, and a deleted conversation fails it. Anything
 * else is retried on the next run without moving the user's send time, until
 * REPLY_CHECK_RETRY_WINDOW_MS past it, when it fails with a Retry option.
 */
export function classifyReplyCheckFailure({
  error,
  providerName,
  sendAt,
  now,
}: {
  error: unknown;
  providerName: string;
  sendAt: Date;
  now: Date;
}): {
  status: "PENDING" | "BLOCKED_AUTH" | "FAILED";
  error: string;
} {
  if (
    (providerName === "google" || providerName === "microsoft") &&
    classifyEmailAccountProviderIssue({ error, provider: providerName })
  )
    return {
      status: "BLOCKED_AUTH",
      error: "Reconnect your email account to send this reply.",
    };
  if (isThreadNotFoundError(error))
    return {
      status: "FAILED",
      error: "The conversation no longer exists, so this reply was not sent.",
    };
  if (now.getTime() - sendAt.getTime() > REPLY_CHECK_RETRY_WINDOW_MS)
    return {
      status: "FAILED",
      error:
        "Could not check the conversation for a reply, so this reply was not sent. Retry to send it.",
    };
  return {
    status: "PENDING",
    error: "Checking for a reply before sending. Retrying shortly.",
  };
}

/**
 * The webhook cancels a send as soon as a recipient replies, but it can lag
 * behind the send time. Once the job holds the row, it reads the thread one
 * last time. If that read fails, the send does not go out unchecked:
 * classifyReplyCheckFailure decides whether it waits, blocks or fails.
 */
async function checkReplyBeforeSend({
  row,
  ownerEmail,
  providerName,
  getEmailProvider,
  claimedWhere,
  logger,
  now,
}: {
  row: ScheduledEmail;
  ownerEmail: string;
  providerName: string;
  getEmailProvider: () => Promise<EmailProvider>;
  claimedWhere: {
    id: string;
    status: "PROCESSING";
    processingStartedAt: Date;
  };
  logger: Logger;
  now: Date;
}): Promise<"send" | "cancelled" | "retry"> {
  let messages: Awaited<ReturnType<EmailProvider["getThreadMessages"]>>;
  try {
    const provider = await getEmailProvider();
    messages = await provider.getThreadMessages(row.threadId ?? "");
  } catch (error) {
    const failure = classifyReplyCheckFailure({
      error,
      providerName,
      sendAt: row.sendAt,
      now,
    });
    logger.warn("Could not check for a reply before sending", {
      error,
      status: failure.status,
    });
    await prisma.scheduledEmail.updateMany({
      where: claimedWhere,
      data: failure,
    });
    return "retry";
  }
  const reply = findRecipientReply(messages, {
    recipients: getScheduledRecipients(row.payload),
    ownerEmail,
    scheduledAt: row.createdAt,
  });
  if (!reply) return "send";
  await markCancelledByReply({ where: claimedWhere, now });
  logger.info("Scheduled send cancelled because a recipient replied first");
  return "cancelled";
}

export function hasReplySince(
  messages: Awaited<ReturnType<EmailProvider["getThreadMessages"]>>,
  ownerEmail: string,
  sentAt: Date,
) {
  return messages.some(
    (message) =>
      !message.labelIds?.includes("DRAFT") &&
      !message.labelIds?.includes("SENT") &&
      !isSameEmailAddress(message.headers.from, ownerEmail) &&
      getMessageTimestamp({
        ...message,
        date: message.date || message.headers.date,
      }) > sentAt.getTime(),
  );
}

async function processReminder(row: ScheduledEmail, logger: Logger, now: Date) {
  if (!row.sentAt) return;
  const claim = await prisma.scheduledEmail.updateMany({
    where: {
      id: row.id,
      status: "SENT",
      OR: [
        { reminderStatus: "PENDING" },
        {
          reminderStatus: "PROCESSING",
          reminderStartedAt: { lte: new Date(now.getTime() - LEASE_MS) },
        },
      ],
    },
    data: { reminderStatus: "PROCESSING", reminderStartedAt: now },
  });
  if (!claim.count) return;
  const where = {
    id: row.id,
    reminderStatus: "PROCESSING" as const,
    reminderStartedAt: now,
  };
  try {
    if (!row.threadId) {
      await prisma.scheduledEmail.updateMany({
        where,
        data: { reminderStatus: "COMPLETED" },
      });
      return;
    }
    const account = await prisma.emailAccount.findUniqueOrThrow({
      where: { id: row.emailAccountId },
      include: { account: true },
    });
    const provider = await createEmailProvider({
      emailAccountId: row.emailAccountId,
      provider: account.account.provider,
      logger,
    });
    const messages = await provider.getThreadMessages(row.threadId);
    if (!hasReplySince(messages, account.email, row.sentAt))
      await provider.unarchiveThread(row.threadId);
    await prisma.scheduledEmail.updateMany({
      where,
      data: { reminderStatus: "COMPLETED" },
    });
  } catch (error) {
    logger.error("Email reminder failed", { error, scheduledEmailId: row.id });
    // Retain the lease to avoid tight retries and recover on the next stale scan.
  }
}

export async function processDueScheduledEmails(
  logger: Logger,
  now = new Date(),
) {
  const stale = new Date(now.getTime() - LEASE_MS);
  const rows = await prisma.scheduledEmail.findMany({
    where: {
      OR: [
        { status: "PENDING", sendAt: { lte: now } },
        { status: "PROCESSING", processingStartedAt: { lte: stale } },
        { status: "SENT", remindAt: { lte: now }, reminderStatus: "PENDING" },
        {
          status: "SENT",
          remindAt: { lte: now },
          reminderStatus: "PROCESSING",
          reminderStartedAt: { lte: stale },
        },
      ],
    },
    orderBy: { sendAt: "asc" },
    take: 100,
  });
  await mapWithConcurrency(rows, 5, async (row) => {
    const scopedLogger = logger.with({
      emailAccountId: row.emailAccountId,
      scheduledEmailId: row.id,
    });
    try {
      if (row.status === "SENT") await processReminder(row, scopedLogger, now);
      else await processScheduledEmail(row.id, scopedLogger, now);
    } catch (error) {
      scopedLogger.error("Failed to process scheduled email", { error });
    }
  });
  return { processed: rows.length };
}

function getSentThreadId(result: unknown) {
  if (result && typeof result === "object" && "threadId" in result) {
    const { threadId } = result as { threadId?: unknown };
    if (typeof threadId === "string" && threadId) return threadId;
  }
  return null;
}

function hashPayload(input: z.infer<typeof scheduleEmailBody>) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function assertReusableRequest(
  row: Pick<ScheduledEmail, "payloadHash" | "status">,
  payloadHash: string,
) {
  if (row.payloadHash !== payloadHash)
    throw new SafeError(
      "This send request was already used for a different email.",
    );
  if (row.status === "CANCELLED")
    throw new SafeError(
      "This scheduled reply was cancelled. Start a new reply to send this message.",
    );
}
