import {
  canonicalizeEmailAddress,
  getNewsletterSenderDisplayName,
} from "@/utils/email";
import type { EmailProvider, EmailFilter } from "@/utils/email/types";
import type { SenderEmailStats } from "@/utils/sender-stats";
import type { NewsletterStatus } from "@/generated/prisma/enums";
import {
  createNewsletterStatusMap,
  createSenderFilterLookup,
} from "@/utils/senders/filters";

export function enrichSenderStats({
  stats,
  emailFilters,
  emailProvider,
  newsletterStatuses,
}: {
  stats: SenderEmailStats[];
  emailFilters: EmailFilter[];
  emailProvider: EmailProvider;
  newsletterStatuses: { email: string; status: NewsletterStatus | null }[];
}) {
  const filterLookup = createSenderFilterLookup(emailFilters, emailProvider);
  const statusBySender = createNewsletterStatusMap(newsletterStatuses);

  const senders = stats.map((email) => {
    const from = canonicalizeEmailAddress(email.from);
    return {
      name: from,
      fromName: getNewsletterSenderDisplayName({
        email: from,
        fromName: email.fromName,
        minFromName: email.minFromName,
        maxFromName: email.fromName,
      }),
      value: email.count,
      inboxEmails: email.inboxEmails,
      readEmails: email.readEmails,
      lastEmailAt: email.lastEmailAt,
      unsubscribeLink: email.unsubscribeLink,
      autoArchived: filterLookup.findAutoArchive(from),
      labelFilters: filterLookup.findLabelFilters(from),
      status: statusBySender.get(from),
    };
  });
  return { senders, statusBySender };
}
