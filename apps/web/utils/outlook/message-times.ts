import type { SenderMessageTime } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import type { OutlookClient } from "@/utils/outlook/client";
import {
  encodeODataFilter,
  escapeODataString,
} from "@/utils/outlook/odata-escape";
import { withMicrosoftGraphRetry } from "@/utils/outlook/retry";

/** Graph's page cap for one request. */
const MAX_PAGE_SIZE = 50;

type MessageTimeRow = {
  receivedDateTime?: string | null;
  from?: { emailAddress?: { address?: string | null } | null } | null;
  internetMessageHeaders?: { name?: string | null; value?: string | null }[];
};

/**
 * When a sender's messages arrived, in one Graph request that selects only
 * the received time, the sender and the headers (for In-Reply-To). Bodies are
 * never fetched.
 */
export async function getOutlookMessageTimesFromSender(
  client: OutlookClient,
  {
    senderEmail,
    maxResults,
    after,
  }: { senderEmail: string; maxResults: number; after?: Date },
  logger: Logger,
): Promise<SenderMessageTime[]> {
  const filters = [
    `from/emailAddress/address eq '${escapeODataString(senderEmail)}'`,
    ...(after ? [`receivedDateTime gt ${after.toISOString()}`] : []),
  ];
  const response: { value?: MessageTimeRow[] } = await withMicrosoftGraphRetry(
    () =>
      client
        .getClient()
        .api("/me/messages")
        .filter(encodeODataFilter(filters.join(" and ")))
        .select("receivedDateTime,from,internetMessageHeaders")
        .top(Math.min(maxResults, MAX_PAGE_SIZE))
        .get(),
    logger,
  );

  const times: SenderMessageTime[] = [];
  for (const row of response.value ?? []) {
    const timestamp = row.receivedDateTime
      ? new Date(row.receivedDateTime).getTime()
      : Number.NaN;
    if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
    times.push({
      timestamp,
      from: row.from?.emailAddress?.address ?? "",
      isReply: Boolean(
        row.internetMessageHeaders?.some(
          (header) => header.name?.toLowerCase() === "in-reply-to",
        ),
      ),
    });
  }
  return times;
}
