import type { ScheduledEmailStatus } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import { canonicalizeEmailAddress, extractEmailAddresses } from "@/utils/email";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import type { Logger } from "@/utils/logger";

// Superhuman's "Cancel if they reply first". A scheduled reply marked
// cancelOnReply is called off when any of its recipients writes in the thread
// before the send time. Two paths do it, and both are race-safe because each
// cancel is a single conditional update on a status the send job's claim also
// conditions on, so exactly one of them wins:
// - the mail webhook, as soon as the recipient's message arrives;
// - the send job, which checks the thread once more after claiming the row and
//   before sending, for a reply whose webhook has not been processed yet.

/** Statuses a send can still be called off from. PROCESSING has started. */
export const CANCELLABLE_SCHEDULED_STATUSES: ScheduledEmailStatus[] = [
  "PENDING",
  "BLOCKED_AUTH",
  "FAILED",
];

type ThreadMessage = {
  headers: { from: string };
  labelIds?: string[];
  internalDate?: string | null;
  date?: string;
};

/** The addresses a scheduled email goes to, lowercased. */
export function getScheduledRecipients(payload: unknown): Set<string> {
  const email =
    payload && typeof payload === "object" && "email" in payload
      ? (payload as { email?: Record<string, unknown> }).email
      : undefined;
  const recipients = new Set<string>();
  for (const field of ["to", "cc", "bcc"] as const) {
    const header = email?.[field];
    if (typeof header !== "string") continue;
    for (const address of extractEmailAddresses(header))
      recipients.add(address.toLowerCase());
  }
  return recipients;
}

/**
 * Whether a message counts as the recipient replying first: it comes from one
 * of the scheduled email's recipients, is not the user's own or a draft, and
 * was written after the email was scheduled.
 */
export function isRecipientReply(
  message: ThreadMessage,
  {
    recipients,
    ownerEmail,
    scheduledAt,
  }: { recipients: Set<string>; ownerEmail: string; scheduledAt: Date },
) {
  if (message.labelIds?.includes("DRAFT") || message.labelIds?.includes("SENT"))
    return false;
  const from = canonicalizeEmailAddress(message.headers.from);
  if (!from || from === canonicalizeEmailAddress(ownerEmail)) return false;
  if (!recipients.has(from)) return false;
  const writtenAt = getMessageTimestamp({
    internalDate: message.internalDate,
    date: message.date || "",
  });
  return writtenAt >= scheduledAt.getTime();
}

export function findRecipientReply<T extends ThreadMessage>(
  messages: readonly T[],
  options: { recipients: Set<string>; ownerEmail: string; scheduledAt: Date },
) {
  return messages.find((message) => isRecipientReply(message, options));
}

/**
 * Cancels the account's pending sends in this thread that asked to be called
 * off by a reply, when the message is from one of their recipients. Called by
 * the mail webhook for every incoming message. Returns the cancelled ids.
 */
export async function cancelScheduledEmailsOnReply({
  emailAccountId,
  ownerEmail,
  threadId,
  message,
  logger,
  now = new Date(),
}: {
  emailAccountId: string;
  ownerEmail: string;
  threadId: string | null | undefined;
  message: ThreadMessage;
  logger: Logger;
  now?: Date;
}): Promise<string[]> {
  if (!threadId) return [];
  const rows = await prisma.scheduledEmail.findMany({
    where: {
      emailAccountId,
      threadId,
      cancelOnReply: true,
      heldForUndo: false,
      status: { in: CANCELLABLE_SCHEDULED_STATUSES },
    },
    select: { id: true, payload: true, createdAt: true },
  });
  const cancelled: string[] = [];
  for (const row of rows) {
    if (
      !isRecipientReply(message, {
        recipients: getScheduledRecipients(row.payload),
        ownerEmail,
        scheduledAt: row.createdAt,
      })
    )
      continue;
    if (await markCancelledByReply({ where: { id: row.id }, now }))
      cancelled.push(row.id);
  }
  if (cancelled.length)
    logger.info("Cancelled scheduled sends because a recipient replied", {
      count: cancelled.length,
    });
  return cancelled;
}

/**
 * The single conditional update both paths use. The send job passes its own
 * claim (PROCESSING with its lease time) as the condition instead.
 */
export async function markCancelledByReply({
  where,
  now,
}: {
  where:
    | { id: string }
    | { id: string; status: "PROCESSING"; processingStartedAt: Date };
  now: Date;
}) {
  const result = await prisma.scheduledEmail.updateMany({
    where: {
      ...where,
      ...("status" in where
        ? {}
        : { status: { in: CANCELLABLE_SCHEDULED_STATUSES } }),
      cancelOnReply: true,
    },
    data: {
      status: "CANCELLED",
      reminderStatus: "CANCELLED",
      cancelledByReplyAt: now,
      error: null,
    },
  });
  return result.count > 0;
}
