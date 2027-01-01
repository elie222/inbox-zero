import { canonicalizeEmailAddress, extractEmailAddresses } from "@/utils/email";
import { isSafeExternalHttpUrl } from "@inboxzero/network/safe-url";
import type { EmailProvider } from "@/utils/email/types";
import { getHttpUnsubscribeLink } from "@/utils/parse/unsubscribe";
import { findUnsubscribeLink } from "@/utils/parse/parseHtml.server";
import type { ParsedMessageHeaders } from "@/utils/types";

// A sender can use the same URL for several subscriptions. Both the HTTP form
// and the browser job must resolve it against the same set of mailbox evidence.
export async function findMailboxUnsubscribeTarget({
  provider,
  senderEmail,
  accountEmail,
  requestedUrl,
}: {
  provider: EmailProvider;
  senderEmail: string;
  accountEmail: string;
  requestedUrl?: string | null;
}) {
  const { messages } = await provider.getMessagesFromSender({
    senderEmail,
    maxResults: 5,
  });
  let url = requestedUrl;
  const matched: ParsedMessageHeaders[] = [];
  for (const message of messages) {
    if (canonicalizeEmailAddress(message.headers.from) !== senderEmail)
      continue;
    const link = getHttpUnsubscribeLink({
      listUnsubscribeHeader: message.headers["list-unsubscribe"],
      unsubscribeLink: findUnsubscribeLink(message.textHtml),
    });
    if (!link || !isSafeExternalHttpUrl(link)) continue;
    // Browser-only discovery must never dispatch a non-HTTPS link.
    if (!url && link.startsWith("https:")) url = link;
    if (link === url) matched.push(message.headers);
  }
  if (!url || !matched.length) return;
  const verifiedAliases = matched.some(
    (headers) => headers["x-simplelogin-envelope-to"],
  )
    ? (await provider.getSendAsAddresses()).map((address) =>
        canonicalizeEmailAddress(address.email),
      )
    : [];
  const recipients = new Set(
    matched.map((headers) =>
      getUnsubscribeRecipient({ headers, accountEmail, verifiedAliases }),
    ),
  );
  const [recipientEmail] = recipients;
  return {
    url,
    recipientEmail: recipients.size === 1 ? recipientEmail : undefined,
  };
}

export function getUnsubscribeRecipient({
  headers,
  accountEmail,
  verifiedAliases = [],
}: {
  headers: Pick<
    ParsedMessageHeaders,
    "to" | "cc" | "bcc" | "x-simplelogin-envelope-to"
  >;
  accountEmail: string;
  verifiedAliases?: string[];
}): string | undefined {
  const account = canonicalizeEmailAddress(accountEmail);
  const recipients = getAddresses(headers.to, headers.cc, headers.bcc);
  if (recipients.includes(account)) return accountEmail;

  // Routing headers are sender-controlled. An unverified forwarding address
  // is not a reason to submit it, or to reveal the mailbox behind it.
  if (headers["x-simplelogin-envelope-to"]) {
    const aliases = getAddresses(headers["x-simplelogin-envelope-to"]);
    if (aliases.length !== 1) return;
    const [alias] = aliases;
    if (
      alias.replace(/\+[^@]*@/, "@") === account ||
      verifiedAliases.includes(alias)
    )
      return alias;
    return;
  }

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
