import { subDays } from "date-fns/subDays";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

/**
 * Recent Opens keeps each tracked message's subject and recipients. Once a
 * message has not been opened for this long they are cleared; if it is
 * opened again, the feed reads them from the mailbox once more.
 */
export const SENT_MESSAGE_OPEN_DETAILS_RETENTION_DAYS = 90;

export async function enforceSentMessageOpenDetailsRetention({
  days = SENT_MESSAGE_OPEN_DETAILS_RETENTION_DAYS,
  logger,
  now = new Date(),
}: {
  days?: number;
  logger: Logger;
  now?: Date;
}) {
  if (!Number.isInteger(days) || days < 0)
    throw new Error(
      "Sent message open details retention days must be a non-negative integer",
    );

  const cutoff = subDays(now, days);
  const { count } = await prisma.sentMessageOpen.updateMany({
    where: {
      OR: [{ subject: { not: null } }, { recipients: { not: null } }],
      AND: [
        {
          OR: [
            { lastOpenedAt: { lt: cutoff } },
            { lastOpenedAt: null, createdAt: { lt: cutoff } },
          ],
        },
      ],
    },
    data: { subject: null, recipients: null },
  });

  const result = { cutoff, sentMessageOpens: count };
  logger.info("Applied sent message open details retention", result);
  return result;
}

/** Switching read statuses off clears the account's stored details. */
export async function clearSentMessageOpenDetails(emailAccountId: string) {
  await prisma.sentMessageOpen.updateMany({
    where: {
      emailAccountId,
      OR: [{ subject: { not: null } }, { recipients: { not: null } }],
    },
    data: { subject: null, recipients: null },
  });
}
