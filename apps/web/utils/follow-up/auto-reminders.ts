import { TZDate } from "@date-fns/tz";
import { isWeekend } from "date-fns/isWeekend";
import type { FollowUpReminderMode } from "@/generated/prisma/enums";
import {
  canonicalizeEmailAddress,
  extractDomainFromEmail,
  extractEmailAddresses,
  isPublicEmailDomain,
} from "@/utils/email";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";

// Superhuman's Auto Reminders. A sent conversation that gets no reply within
// the account's followUpAwaitingReplyDays (counted on weekdays only) comes back
// to the top of the inbox, unread and marked with the Follow-up label, like a
// returned reminder. The mode picks which sent conversations are watched:
// - OFF: none return; the Follow-up label alone still marks them, as before;
// - AI: the ones the reply tracker's AI judged to be awaiting a reply;
// - EXTERNAL: every one with a recipient outside the user's own domain, with
//   no AI involved.

export const FOLLOW_UP_REMINDER_MODES = ["OFF", "AI", "EXTERNAL"] as const;

export function returnsToInbox(mode: FollowUpReminderMode | null | undefined) {
  return mode === "AI" || mode === "EXTERNAL";
}

/**
 * Whether a message goes to anyone outside the user's organisation. On a
 * public mail domain, where the domain says nothing about the organisation,
 * every other address counts as external.
 */
export function hasExternalRecipient(
  headers: { to?: string; cc?: string; bcc?: string },
  ownerEmail: string,
) {
  const owner = canonicalizeEmailAddress(ownerEmail);
  const ownerDomain = extractDomainFromEmail(owner).toLowerCase();
  const sharedDomain =
    Boolean(ownerDomain) && !isPublicEmailDomain(ownerDomain);
  for (const header of [headers.to, headers.cc, headers.bcc]) {
    if (!header) continue;
    for (const address of extractEmailAddresses(header)) {
      const recipient = address.toLowerCase();
      if (!recipient || recipient === owner) continue;
      if (!sharedDomain) return true;
      if (extractDomainFromEmail(recipient).toLowerCase() !== ownerDomain)
        return true;
    }
  }
  return false;
}

/** Reminders come back on weekdays only, in the user's time zone. */
export function isWeekendForUser(now: Date, timezone: string | null) {
  let zone = "UTC";
  if (timezone) {
    try {
      Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(now);
      zone = timezone;
    } catch {
      zone = "UTC";
    }
  }
  return isWeekend(new TZDate(now.getTime(), zone));
}

/**
 * How many cron runs try to bring one reminder back before giving up. A
 * failed return leaves the tracker without reminderReturnedAt, so the next
 * run tries again until this many attempts are spent.
 */
export const MAX_REMINDER_RETURN_ATTEMPTS = 3;

/**
 * Brings a sent conversation back to the inbox, unread, as a returned
 * reminder, through the provider (Gmail labels the thread; Outlook moves or
 * copies a message into the Inbox). Returns whether anything reached the
 * inbox; callers count a reminder as returned only then.
 */
export async function returnThreadToInbox({
  provider,
  threadId,
  logger,
}: {
  provider: Pick<EmailProvider, "returnSentConversationToInbox">;
  threadId: string;
  logger: Logger;
}) {
  const result = await provider.returnSentConversationToInbox(threadId);
  if (!result.surfaced)
    logger.warn("Reminder found nothing to put back in the inbox", {
      method: result.method,
    });
  return result;
}
