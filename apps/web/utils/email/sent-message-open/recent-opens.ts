import prisma from "@/utils/prisma";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { sentMessageOpenDetails } from "@/utils/email/sent-message-open/sent-message-open.server";

export const RECENT_OPENS_DEFAULT_LIMIT = 50;
export const RECENT_OPENS_MAX_LIMIT = 100;
// Messages sent before subjects and recipients were stored are read from the
// mailbox once and remembered (as empty details when the mailbox no longer has
// the message); this caps the reads one request may make.
const BACKFILL_MAX_PER_REQUEST = 20;

export type RecentOpen = {
  messageId: string;
  threadId: string | null;
  /** Null when the message has none or could not be read from the mailbox. */
  subject: string | null;
  /** Everyone the message went to. One pixel serves them all, so an open cannot name which one. */
  recipients: string | null;
  firstOpenedAt: string | null;
  lastOpenedAt: string | null;
  openCount: number;
};

export type RecentOpens = {
  /** Read statuses (open tracking) are switched on for this account. */
  readStatusEnabled: boolean;
  opens: RecentOpen[];
};

/**
 * Superhuman's Recent Opens feed: the account's sent messages, most recently
 * opened first, with who they went to and how often they were opened. Empty
 * while read statuses are switched off. Shared by the API route, the page and
 * the MCP tool.
 */
export async function listRecentOpens({
  emailAccountId,
  limit = RECENT_OPENS_DEFAULT_LIMIT,
  getProvider,
  logger,
}: {
  emailAccountId: string;
  limit?: number;
  /** Reads older messages' subject and recipients from the mailbox. */
  getProvider?: () => Promise<EmailProvider>;
  logger: Logger;
}): Promise<RecentOpens> {
  const account = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { sentMessageOpenTrackingEnabled: true },
  });
  if (!account?.sentMessageOpenTrackingEnabled)
    return { readStatusEnabled: false, opens: [] };

  const rows = await prisma.sentMessageOpen.findMany({
    where: {
      emailAccountId,
      messageId: { not: null },
      lastOpenedAt: { not: null },
    },
    orderBy: { lastOpenedAt: "desc" },
    take: clampLimit(limit),
    select: {
      id: true,
      messageId: true,
      threadId: true,
      subject: true,
      recipients: true,
      firstOpenedAt: true,
      lastOpenedAt: true,
      openCount: true,
    },
  });

  const missing = rows
    .filter((row) => row.subject === null && row.recipients === null)
    .slice(0, BACKFILL_MAX_PER_REQUEST);
  if (missing.length && getProvider) {
    try {
      const provider = await getProvider();
      const messages = await provider.getMessagesBatch(
        missing.flatMap((row) => (row.messageId ? [row.messageId] : [])),
      );
      const byId = new Map(messages.map((message) => [message.id, message]));
      await Promise.all(
        missing.map(async (row) => {
          const message = row.messageId ? byId.get(row.messageId) : undefined;
          // A message the mailbox no longer has (deleted, or a stale id) is
          // marked with empty details, so it is read only once.
          const details = message
            ? sentMessageOpenDetails({
                subject: message.headers.subject,
                to: message.headers.to,
                cc: message.headers.cc,
              })
            : { subject: "", recipients: "" };
          Object.assign(row, details);
          await prisma.sentMessageOpen.update({
            where: { id: row.id },
            data: details,
          });
        }),
      );
    } catch (error) {
      logger.warn("Couldn't read sent messages for Recent Opens", { error });
    }
  }

  return {
    readStatusEnabled: true,
    opens: rows.flatMap((row) =>
      row.messageId
        ? [
            {
              messageId: row.messageId,
              threadId: row.threadId,
              // Empty details mean the message could not be read.
              subject: row.subject || null,
              recipients: row.recipients || null,
              firstOpenedAt: row.firstOpenedAt?.toISOString() ?? null,
              lastOpenedAt: row.lastOpenedAt?.toISOString() ?? null,
              openCount: row.openCount,
            },
          ]
        : [],
    ),
  };
}

function clampLimit(limit: number) {
  if (!Number.isFinite(limit)) return RECENT_OPENS_DEFAULT_LIMIT;
  return Math.min(Math.max(Math.floor(limit), 1), RECENT_OPENS_MAX_LIMIT);
}
