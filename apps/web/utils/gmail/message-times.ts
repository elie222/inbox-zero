import type { gmail_v1 } from "@googleapis/gmail";
import type { SenderMessageTime } from "@/utils/email/types";
import { getMessages } from "@/utils/gmail/message";
import { withGmailRetry } from "@/utils/gmail/retry";
import { GmailLabel } from "@/utils/gmail/label";

const METADATA_HEADERS = ["From", "In-Reply-To"];
const FETCH_CONCURRENCY = 5;

/**
 * When a sender's messages arrived, read as metadata: a list call, then one
 * headers-only get per message, a few at a time. Bodies are never fetched.
 */
export async function getGmailMessageTimesFromSender(
  gmail: gmail_v1.Gmail,
  {
    senderEmail,
    maxResults,
    after,
  }: { senderEmail: string; maxResults: number; after?: Date },
): Promise<SenderMessageTime[]> {
  const query = [
    `from:${senderEmail}`,
    after ? `after:${Math.floor(after.getTime() / 1000) - 1}` : "",
    `-label:${GmailLabel.DRAFT}`,
  ]
    .filter(Boolean)
    .join(" ");
  const { messages } = await getMessages(gmail, { query, maxResults });

  const times: SenderMessageTime[] = [];
  for (let i = 0; i < messages.length; i += FETCH_CONCURRENCY) {
    const group = messages.slice(i, i + FETCH_CONCURRENCY);
    const fetched = await Promise.all(
      group.map((message) =>
        withGmailRetry(() =>
          gmail.users.messages.get({
            userId: "me",
            id: message.id,
            format: "metadata",
            metadataHeaders: METADATA_HEADERS,
          }),
        ),
      ),
    );
    for (const { data } of fetched) {
      const timestamp = Number(data.internalDate);
      if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
      const header = (name: string) =>
        data.payload?.headers?.find(
          (h) => h.name?.toLowerCase() === name.toLowerCase(),
        )?.value ?? "";
      times.push({
        timestamp,
        from: header("From"),
        isReply: Boolean(header("In-Reply-To")),
      });
    }
  }
  return times;
}
