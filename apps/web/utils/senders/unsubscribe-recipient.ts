import { canonicalizeEmailAddress, extractEmailAddresses } from "@/utils/email";
import type { ParsedMessageHeaders } from "@/utils/types";

/**
 * The address to give an unsubscribe form: the one the sender mailed, when the
 * message shows it belongs to the account. Mail sent to a plus address or a
 * SimpleLogin alias is subscribed under that address, and the account address
 * is what the alias is there to keep from the sender.
 *
 * Any other address on the message could be a list or someone else, so the
 * form gets the account address, as before.
 */
export function getUnsubscribeRecipient({
  headers,
  accountEmail,
}: {
  headers: Pick<
    ParsedMessageHeaders,
    "to" | "cc" | "bcc" | "x-simplelogin-envelope-to"
  >;
  accountEmail: string;
}): string {
  const account = canonicalizeEmailAddress(accountEmail);
  const recipients = getAddresses(headers.to, headers.cc, headers.bcc);
  if (recipients.includes(account)) return accountEmail;

  // The alias SimpleLogin received the mail on, even when it isn't on To.
  const aliases = getAddresses(headers["x-simplelogin-envelope-to"]);
  if (aliases.length === 1) return aliases[0];

  const plusAddresses = recipients.filter(
    (email) => email.replace(/\+[^@]*@/, "@") === account,
  );
  if (plusAddresses.length === 1) return plusAddresses[0];

  return accountEmail;
}

function getAddresses(...headers: (string | undefined)[]) {
  const addresses = headers
    .flatMap((header) => extractEmailAddresses(header ?? ""))
    .map((email) => email.toLowerCase());
  return [...new Set(addresses)];
}
