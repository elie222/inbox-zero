import { enrichSenderStats } from "@/utils/senders/enrich";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { NewsletterStatus } from "@/generated/prisma/enums";
import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import { executeDurableEmailSend } from "@/utils/email/durable-email-send";
import { createEmailProvider } from "@/utils/email/provider";
import type { Logger } from "@/utils/logger";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import prisma from "@/utils/prisma";
import { scheduleEmailBody } from "@/utils/actions/scheduled-email.validation";
import {
  cancelScheduledEmail,
  listUpcomingScheduledEmails,
  scheduleEmail,
} from "@/utils/scheduled-email/service";
import {
  getSenderEmailStats,
  senderStatsOrderBySchema,
} from "@/utils/sender-stats";
import { getNewsletterStatuses } from "@/utils/senders/filters";
import {
  setSenderStatusWithAutoArchive,
  unsubscribeSenderAndMark,
} from "@/utils/senders/unsubscribe";
import { extractEmailOrThrow } from "@/utils/senders/record";
import {
  SNOOZE_MODE_NAMES,
  type SnoozeModeName,
  toSnoozeMode,
} from "@/utils/snooze/mode";
import { listSnoozedThreads } from "@/utils/snooze/list";
import { snoozeThreads } from "@/utils/snooze/snooze";
import { unsnoozeThreads } from "@/utils/snooze/unsnooze";
import { textToHtmlParagraphs } from "@/utils/string";
import { getComments, postComment } from "@/utils/team-comments/comments";

const MAX_LIST_LIMIT = 50;
const MAX_SNOOZE_BATCH = 50;

export const snoozeThreadsInputShape = {
  ...mcpAccountSelectorShape,
  threadIds: z
    .array(z.string().trim().min(1).max(512))
    .min(1)
    .max(MAX_SNOOZE_BATCH)
    .describe("One or more thread IDs to snooze."),
  snoozedUntil: z.iso
    .datetime()
    .optional()
    .describe(
      "Future ISO-8601 timestamp when the threads should return. Required unless mode is someday, which ignores it.",
    ),
  mode: z
    .enum(SNOOZE_MODE_NAMES)
    .optional()
    .describe(
      "regardless (default) returns the threads at snoozedUntil whatever happens; if_no_reply returns them only if nobody else has replied by then (a reply cancels the reminder); someday parks them with no date until unsnoozed.",
    ),
};

export const unsnoozeThreadsInputShape = {
  ...mcpAccountSelectorShape,
  threadIds: z
    .array(z.string().trim().min(1).max(512))
    .min(1)
    .max(MAX_SNOOZE_BATCH)
    .describe("One or more snoozed thread IDs to restore to the inbox."),
  snoozedThreadIds: z
    .array(z.string().trim().min(1).max(512))
    .min(1)
    .max(MAX_SNOOZE_BATCH)
    .optional()
    .describe(
      "The reminder ids (id from list_snoozed_threads) to remove. A thread whose reminder has since been replaced is left alone.",
    ),
};

export const listSendersInputShape = {
  ...mcpAccountSelectorShape,
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
  cursor: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("nextCursor from a previous list_senders call."),
  search: z.string().trim().min(1).max(200).optional(),
  orderBy: senderStatsOrderBySchema.optional(),
  orderDirection: z.enum(["asc", "desc"]).optional(),
  fromDate: z.number().int().optional(),
  toDate: z.number().int().optional(),
};

export const manageSenderInputShape = {
  ...mcpAccountSelectorShape,
  senderEmail: z
    .string()
    .trim()
    .min(1)
    .describe("Sender email address from list_senders."),
  action: z
    .enum(["unsubscribe", "auto_archive", "approve", "bulk_archive"])
    .describe(
      "Action to take: unsubscribe (attempt one-click/link unsubscribe and mark unsubscribed), auto_archive (create auto-archive filter), approve (keep in inbox and remove auto-archive filters), or bulk_archive (archive existing inbox emails from this sender).",
    ),
  unsubscribeLink: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional unsubscribe URL from list_senders."),
  listUnsubscribeHeader: z.string().trim().min(1).optional(),
  labelId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional Gmail label ID to apply when auto-archiving."),
  labelName: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional label/folder name to apply when auto-archiving."),
};

export const sendEmailInputShape = {
  ...mcpAccountSelectorShape,
  to: z
    .string()
    .trim()
    .min(1)
    .describe("Recipient email address or comma-separated addresses."),
  cc: z.string().trim().min(1).optional(),
  bcc: z.string().trim().min(1).optional(),
  subject: z.string().trim().min(1).max(300),
  body: z
    .string()
    .trim()
    .min(1)
    .describe("Email body. Plain text is converted to HTML."),
  replyToMessageId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional messageId from read_thread to send as a reply."),
  draftId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional existing draft ID that this send replaces."),
  mutationId: z
    .string()
    .uuid()
    .optional()
    .describe(
      "Optional UUID identifying this send. Retrying with the same mutationId and content returns the earlier outcome instead of sending again; reusing it for different content is rejected.",
    ),
};

export const scheduleEmailInputShape = {
  ...mcpAccountSelectorShape,
  to: z
    .string()
    .trim()
    .min(1)
    .describe("Recipient email address or comma-separated addresses."),
  cc: z.string().trim().min(1).optional(),
  bcc: z.string().trim().min(1).optional(),
  subject: z.string().trim().min(1).max(300),
  body: z
    .string()
    .trim()
    .min(1)
    .describe("Email body. Plain text is converted to HTML."),
  sendAt: z.iso
    .datetime()
    .describe("Future ISO-8601 timestamp when the email should be sent."),
  remindAt: z.iso
    .datetime()
    .optional()
    .describe(
      "Optional ISO-8601 timestamp (after sendAt) to set a follow-up reminder.",
    ),
  replyToMessageId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional messageId from read_thread to send as a reply."),
  cancelIfReply: z
    .boolean()
    .optional()
    .describe(
      "Optional, replies only: cancel the send if any recipient writes in the conversation before sendAt. list_scheduled_emails then shows it as CANCELLED with cancelledBecauseTheyReplied.",
    ),
  mutationId: z.string().uuid().optional(),
};

export const listScheduledEmailsInputShape = {
  ...mcpAccountSelectorShape,
  threadId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Optional thread ID to filter scheduled emails to one thread."),
};

export const cancelScheduledEmailInputShape = {
  ...mcpAccountSelectorShape,
  id: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Scheduled email ID from schedule_email or list_scheduled_emails.",
    ),
};

export const listThreadCommentsInputShape = {
  ...mcpAccountSelectorShape,
  conversationId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Shared team conversation ID."),
  threadId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Email thread ID (used if conversationId is omitted)."),
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
  beforeRevision: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("nextCursor from a previous list_thread_comments call."),
};

export const commentOnThreadInputShape = {
  ...mcpAccountSelectorShape,
  conversationId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Shared team conversation ID."),
  threadId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Email thread ID (used if conversationId is omitted)."),
  body: z
    .string()
    .trim()
    .min(1)
    .max(10_000)
    .describe("Internal team comment text."),
  mentionedMemberIds: z.array(z.string().trim().min(1)).max(20).optional(),
  clientMutationId: z.string().uuid().optional(),
};

export async function listSnoozedThreadsForMcp({
  userId,
  emailAccountId,
  emailAddress,
}: {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });

  const { threads } = await listSnoozedThreads(emailAccount.id);
  return { emailAccount, threads };
}

export async function snoozeThreadsForMcp({
  userId,
  threadIds,
  snoozedUntil,
  mode = "regardless",
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  threadIds: string[];
  snoozedUntil?: string;
  mode?: SnoozeModeName;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  let untilDate: Date | null = null;
  if (mode !== "someday") {
    if (!snoozedUntil)
      throw new Error("snoozedUntil is required unless mode is someday.");
    untilDate = new Date(snoozedUntil);
    if (Number.isNaN(untilDate.getTime()) || untilDate <= new Date()) {
      throw new Error("snoozedUntil must be a future ISO-8601 timestamp.");
    }
  }

  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const result = await snoozeThreads({
    emailAccountId: emailAccount.id,
    logger,
    mode: toSnoozeMode(mode),
    ownerEmail: emailAccount.email,
    provider,
    snoozedUntil: untilDate,
    threadIds,
  });

  return {
    emailAccount,
    mode,
    snoozedUntil: untilDate?.toISOString() ?? null,
    ...result,
  };
}

export async function unsnoozeThreadsForMcp({
  userId,
  threadIds,
  snoozedThreadIds,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  threadIds: string[];
  snoozedThreadIds?: string[];
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const result = await unsnoozeThreads({
    emailAccountId: emailAccount.id,
    logger,
    provider,
    threadIds,
    snoozedThreadIds,
  });

  return {
    emailAccount,
    ...result,
  };
}

export async function listSendersForMcp({
  userId,
  limit,
  cursor,
  search,
  orderBy,
  orderDirection,
  fromDate,
  toDate,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  limit?: number;
  cursor?: string;
  search?: string;
  orderBy?: z.infer<typeof senderStatsOrderBySchema>;
  orderDirection?: "asc" | "desc";
  fromDate?: number;
  toDate?: number;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const emailProvider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });

  const [senderStats, emailFilters, newsletterStatuses] = await Promise.all([
    getSenderEmailStats({
      emailAccountId: emailAccount.id,
      fromDate,
      toDate,
      search,
      orderBy,
      orderDirection,
      limit: limit ?? 20,
      cursor,
    }),
    emailProvider.getFiltersList(),
    getNewsletterStatuses({ emailAccountId: emailAccount.id }),
  ]);

  const { senders: enriched } = enrichSenderStats({
    stats: senderStats.senders,
    emailFilters,
    emailProvider,
    newsletterStatuses,
  });
  const senders = enriched.map((sender) => ({
    senderEmail: sender.name,
    fromName: sender.fromName,
    count: sender.value,
    inboxEmails: sender.inboxEmails,
    readEmails: sender.readEmails,
    lastEmailAt: sender.lastEmailAt,
    unsubscribeLink: sender.unsubscribeLink,
    autoArchived: Boolean(sender.autoArchived),
    status: sender.status ?? null,
  }));

  return {
    emailAccount,
    senders,
    nextCursor: senderStats.nextCursor ?? null,
  };
}

export async function manageSenderForMcp({
  userId,
  senderEmail,
  action,
  unsubscribeLink,
  listUnsubscribeHeader,
  labelId,
  labelName,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  senderEmail: string;
  action: "unsubscribe" | "auto_archive" | "approve" | "bulk_archive";
  unsubscribeLink?: string;
  listUnsubscribeHeader?: string;
  labelId?: string;
  labelName?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const sender = extractEmailOrThrow(senderEmail);
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });

  if (action === "unsubscribe") {
    const result = await unsubscribeSenderAndMark({
      emailAccountId: emailAccount.id,
      senderEmail: sender,
      unsubscribeLink,
      listUnsubscribeHeader,
      logger,
    });
    return { emailAccount, action, ...result };
  }

  const emailProvider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });

  if (action === "bulk_archive") {
    const archivedCount = await emailProvider.bulkArchiveSenderOrThrow(
      sender,
      emailAccount.email,
      emailAccount.id,
    );
    return {
      emailAccount,
      action,
      senderEmail: sender,
      archivedCount,
    };
  }

  const status =
    action === "auto_archive"
      ? NewsletterStatus.AUTO_ARCHIVED
      : NewsletterStatus.APPROVED;

  const result = await setSenderStatusWithAutoArchive({
    emailAccountId: emailAccount.id,
    emailProvider,
    senderEmail: sender,
    status,
    labelId,
    labelName,
  });

  return { emailAccount, action, ...result };
}

export async function sendEmailForMcp({
  userId,
  to,
  cc,
  bcc,
  subject,
  body,
  replyToMessageId,
  draftId,
  mutationId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  replyToMessageId?: string;
  draftId?: string;
  mutationId?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  ensureEmailSendingEnabled();
  validateRecipients(to, cc, bcc);

  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  // The durable send hashes queuedAt, so it can't recognise a replay. Key the
  // operation on the caller's ID plus a content fingerprint: an identical
  // retry is answered from the stored outcome, and reusing the ID for
  // different content is rejected like the other durable mail paths.
  const operationId = mutationId
    ? `${mutationId}:${createHash("sha256")
        .update(
          JSON.stringify([
            to,
            cc,
            bcc,
            subject,
            body,
            replyToMessageId,
            draftId,
          ]),
        )
        .digest("hex")}`
    : randomUUID();
  if (mutationId) {
    const previous = await prisma.emailSendOperation.findFirst({
      where: {
        emailAccountId: emailAccount.id,
        clientMutationId: { startsWith: `${mutationId}:` },
      },
      select: { clientMutationId: true, status: true, result: true },
    });
    if (previous && previous.clientMutationId !== operationId) {
      throw new Error(
        "This mutationId was already used for a different email. Use a new mutationId for a new send.",
      );
    }
    if (previous) {
      return {
        emailAccount,
        mutationId,
        status: previous.status === "SENT" ? "already_applied" : "uncertain",
        result: previous.result,
      };
    }
  }

  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const reply = replyToMessageId
    ? await provider.getMessage(replyToMessageId)
    : null;

  const outcome = await executeDurableEmailSend({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
    getEmailProvider: async () => provider,
    input: {
      mutationId: operationId,
      queuedAt: Date.now(),
      threadId: reply?.threadId ?? null,
      messageIds: reply ? [reply.id] : [],
      email: {
        to,
        ...(cc && { cc }),
        ...(bcc && { bcc }),
        subject,
        messageHtml: bodyToHtml(body),
        ...(draftId && { providerDraftId: draftId }),
        ...(reply && {
          replyToEmail: {
            threadId: reply.threadId,
            messageId: reply.id,
            headerMessageId: reply.headers["message-id"],
            references: reply.headers.references,
          },
        }),
      },
    },
  });

  return {
    emailAccount,
    mutationId: mutationId ?? operationId,
    ...outcome,
  };
}

export async function scheduleEmailForMcp({
  userId,
  to,
  cc,
  bcc,
  subject,
  body,
  sendAt,
  remindAt,
  replyToMessageId,
  cancelIfReply = false,
  mutationId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  sendAt: string;
  remindAt?: string;
  replyToMessageId?: string;
  cancelIfReply?: boolean;
  mutationId?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  ensureEmailSendingEnabled();
  validateRecipients(to, cc, bcc);
  if (cancelIfReply && !replyToMessageId)
    throw new Error(
      "cancelIfReply works on replies only: give replyToMessageId, or leave cancelIfReply out for a new conversation.",
    );

  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const reply = replyToMessageId
    ? await (
        await createEmailProvider({
          emailAccountId: emailAccount.id,
          provider: emailAccount.provider,
          logger,
        })
      ).getMessage(replyToMessageId)
    : null;

  const row = await scheduleEmail(
    emailAccount.id,
    scheduleEmailBody.parse({
      clientMutationId: mutationId ?? randomUUID(),
      threadId: reply?.threadId ?? null,
      messageIds: reply ? [reply.id] : [],
      email: {
        to,
        ...(cc && { cc }),
        ...(bcc && { bcc }),
        subject,
        messageHtml: bodyToHtml(body),
        ...(reply && {
          replyToEmail: {
            threadId: reply.threadId,
            messageId: reply.id,
            headerMessageId: reply.headers["message-id"],
            references: reply.headers.references,
          },
        }),
      },
      sendAt,
      remindAt: remindAt ?? null,
      ...(cancelIfReply && { cancelOnReply: true }),
    }),
  );

  return {
    emailAccount,
    id: row.id,
    status: row.status,
    sendAt: row.sendAt.toISOString(),
    remindAt: row.remindAt?.toISOString() ?? null,
    cancelIfReply: row.cancelOnReply,
  };
}

export async function listScheduledEmailsForMcp({
  userId,
  threadId,
  emailAccountId,
  emailAddress,
}: {
  userId: string;
  threadId?: string;
  emailAccountId?: string;
  emailAddress?: string;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });

  if (threadId) {
    const rows = await prisma.scheduledEmail.findMany({
      where: {
        emailAccountId: emailAccount.id,
        threadId,
        heldForUndo: false,
        status: { not: "CANCELLED" },
      },
      select: {
        id: true,
        status: true,
        sendAt: true,
        remindAt: true,
        reminderStatus: true,
        sentAt: true,
        error: true,
      },
      orderBy: { createdAt: "desc" },
      take: MAX_LIST_LIMIT,
    });

    return {
      emailAccount,
      scheduledEmails: rows.map((row) => ({
        id: row.id,
        status: row.status,
        sendAt: row.sendAt.toISOString(),
        remindAt: row.remindAt?.toISOString() ?? null,
        reminderStatus: row.reminderStatus,
        sentAt: row.sentAt?.toISOString() ?? null,
        error: row.error,
      })),
    };
  }

  const { scheduledEmails } = await listUpcomingScheduledEmails(
    emailAccount.id,
  );

  return {
    emailAccount,
    scheduledEmails: scheduledEmails.slice(0, MAX_LIST_LIMIT).map((row) => ({
      id: row.id,
      status: row.status,
      sendAt:
        row.sendAt instanceof Date
          ? row.sendAt.toISOString()
          : String(row.sendAt),
      threadId: row.threadId,
      to: row.to,
      subject: row.subject,
      error: row.error,
      cancelIfReply: row.cancelOnReply,
      // A recipient's reply called the send off; listed for a week.
      ...(row.cancelledByReplyAt && {
        cancelledBecauseTheyReplied: true,
        cancelledAt: new Date(row.cancelledByReplyAt).toISOString(),
      }),
    })),
  };
}

export async function cancelScheduledEmailForMcp({
  userId,
  id,
  emailAccountId,
  emailAddress,
}: {
  userId: string;
  id: string;
  emailAccountId?: string;
  emailAddress?: string;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  await cancelScheduledEmail(emailAccount.id, id);
  return {
    emailAccount,
    id,
    cancelled: true,
  };
}

export async function listThreadCommentsForMcp({
  userId,
  conversationId,
  threadId,
  limit,
  beforeRevision,
  emailAccountId,
  emailAddress,
}: {
  userId: string;
  conversationId?: string;
  threadId?: string;
  limit?: number;
  beforeRevision?: number;
  emailAccountId?: string;
  emailAddress?: string;
}) {
  const { emailAccount, actor, resolvedConversationId } =
    await resolveTeamConversation({
      userId,
      emailAccountId,
      emailAddress,
      conversationId,
      threadId,
    });
  const result = await getComments(actor, {
    conversationId: resolvedConversationId,
    limit: limit ?? 20,
    beforeRevision,
  });

  return {
    emailAccount,
    conversationId: resolvedConversationId,
    ...result,
  };
}

export async function commentOnThreadForMcp({
  userId,
  conversationId,
  threadId,
  body,
  mentionedMemberIds,
  clientMutationId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  conversationId?: string;
  threadId?: string;
  body: string;
  mentionedMemberIds?: string[];
  clientMutationId?: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  const { emailAccount, actor, resolvedConversationId } =
    await resolveTeamConversation({
      userId,
      emailAccountId,
      emailAddress,
      conversationId,
      threadId,
    });
  const comment = await postComment(actor, {
    conversationId: resolvedConversationId,
    body,
    mentionedMemberIds: mentionedMemberIds ?? [],
    clientMutationId: clientMutationId ?? randomUUID(),
    logger,
  });

  return {
    emailAccount,
    conversationId: resolvedConversationId,
    comment,
  };
}

async function resolveTeamConversation({
  userId,
  emailAccountId,
  emailAddress,
  conversationId,
  threadId,
}: {
  userId: string;
  emailAccountId?: string;
  emailAddress?: string;
  conversationId?: string;
  threadId?: string;
}) {
  if (!conversationId && !threadId) {
    throw new Error("Provide either conversationId or threadId.");
  }

  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const member = await prisma.member.findFirst({
    where: {
      emailAccountId: emailAccount.id,
      emailAccount: { userId },
    },
    select: { id: true, organizationId: true },
  });
  if (!member) {
    throw new Error(
      "Team comments are not enabled for this email account (no organization membership found).",
    );
  }

  if (conversationId) {
    return {
      emailAccount,
      actor: { userId, memberId: member.id },
      resolvedConversationId: conversationId,
    };
  }

  const conversation = await prisma.conversation.findFirst({
    where: {
      organizationId: member.organizationId,
      threadId: threadId!,
      status: "ACTIVE",
      participants: {
        some: {
          memberId: member.id,
          active: true,
        },
      },
    },
    select: { id: true },
  });
  if (!conversation) {
    throw new Error(
      "No active shared team conversation found for this thread.",
    );
  }

  return {
    emailAccount,
    actor: { userId, memberId: member.id },
    resolvedConversationId: conversation.id,
  };
}

function validateRecipients(to: string, cc?: string, bcc?: string) {
  for (const value of [to, cc, bcc].filter(Boolean)) {
    const recipients = splitRecipientList(value!);
    const addresses = recipients.map(extractEmailAddress);
    if (
      !addresses.length ||
      addresses.some((address) => !z.email().safeParse(address).success)
    ) {
      throw new Error("Enter valid recipient email addresses.");
    }
  }
}

function bodyToHtml(body: string) {
  if (/<[a-z][\s\S]*>/i.test(body)) return body;
  return textToHtmlParagraphs(body);
}
