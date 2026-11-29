import { getDomain } from "tldts";
import {
  canonicalizeEmailAddress,
  extractDomainFromEmail,
  extractEmailAddresses,
  isPublicEmailDomain,
} from "@/utils/email";
import type { ParsedMessageHeaders } from "@/utils/types";

/**
 * The address to give an unsubscribe form: the one the sender mailed. Mail that
 * reached the account through an alias, a plus address or a catch-all domain is
 * subscribed under that address, and the account address is what the alias is
 * there to keep from the sender.
 */
export function getUnsubscribeRecipient({
  headers,
  senderEmail,
  accountEmail,
}: {
  headers: Pick<ParsedMessageHeaders, "to" | "cc" | "bcc">;
  senderEmail: string;
  accountEmail: string;
}): string {
  const account = canonicalizeEmailAddress(accountEmail);
  const recipients = [headers.to, headers.cc, headers.bcc]
    .flatMap((header) => extractEmailAddresses(header ?? ""))
    .map((email) => email.toLowerCase());

  if (recipients.includes(account)) return accountEmail;

  const plusAddress = recipients.find(
    (email) => removePlusTag(email) === account,
  );
  if (plusAddress) return plusAddress;

  // Bulk mail often goes to the sender's own list address with everyone on Bcc.
  const senderDomain = getOrganizationDomain(senderEmail);
  const candidates = new Set(
    recipients.filter(
      (email) =>
        email !== canonicalizeEmailAddress(senderEmail) &&
        (!senderDomain || getOrganizationDomain(email) !== senderDomain),
    ),
  );
  const [recipient] = candidates;
  return candidates.size === 1 ? recipient : accountEmail;
}

function removePlusTag(email: string) {
  return email.replace(/\+[^@]*@/, "@");
}

// news@mail.example.com and list@example.com belong to the same sender, but
// two gmail.com addresses say nothing about each other.
function getOrganizationDomain(email: string) {
  const domain = extractDomainFromEmail(email).toLowerCase();
  if (!domain || isPublicEmailDomain(domain)) return null;
  return getDomain(domain) ?? domain;
}
