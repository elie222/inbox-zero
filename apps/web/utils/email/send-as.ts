import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import { isMicrosoftProvider } from "@/utils/email/provider-types";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import type { ParsedMessage } from "@/utils/types";

export type SendAsAddress = {
  email: string;
  name?: string;
  isDefault: boolean;
  /** The provider's signature for this address, as HTML. */
  signature?: string;
};

/**
 * The address a reply goes out from: the first of the user's own addresses
 * found among `candidates`, the way Gmail answers mail sent to an alias from
 * that alias. Falls back to the default address.
 */
export function findReplySendAsAddress(
  candidates: string | undefined,
  addresses: SendAsAddress[],
): SendAsAddress | undefined {
  const byEmail = new Map(
    addresses.map((address) => [address.email.toLowerCase(), address]),
  );
  for (const candidate of splitRecipientList(candidates ?? "")) {
    const match = byEmail.get(extractEmailAddress(candidate).toLowerCase());
    if (match) return match;
  }
  return addresses.find((address) => address.isDefault);
}

export function formatSendAsAddress({ email, name }: SendAsAddress) {
  if (!name || name === email) return email;
  return `"${name.replace(/["\\]/g, "\\$&")}" <${email}>`;
}

type SendAsLookup = {
  provider: EmailProvider;
  userEmail: string;
  logger: Logger;
};

// The user's other addresses, so mail from or to an alias is treated as the
// user's own. Outlook can't list aliases, so this is empty there.
export async function getSendAsEmails(
  options: SendAsLookup,
): Promise<string[]> {
  return (await tryGetSendAsEmails(options)) ?? [];
}

export async function tryGetSendAsEmails({
  provider,
  userEmail,
  logger,
}: SendAsLookup): Promise<string[] | null> {
  // Graph cannot enumerate send-as aliases. An empty result would imply a completed lookup.
  if (isMicrosoftProvider(provider.name)) return null;
  try {
    const addresses = await provider.getSendAsAddresses();
    return [
      ...new Set(addresses.map((address) => address.email.toLowerCase())),
    ].filter((email) => email !== userEmail.toLowerCase());
  } catch (error) {
    logger.warn("Failed to load send-as addresses", { error });
    return null;
  }
}

// Mail the user sent from an alias through another client arrives without the
// provider's sent marker, so the From address is checked too.
export function isSentByUser({
  message,
  userEmails,
  provider,
}: {
  message: ParsedMessage;
  userEmails: string[];
  provider: Pick<EmailProvider, "isSentMessage">;
}): boolean {
  if (provider.isSentMessage(message)) return true;
  return matchesUserAddress(message, userEmails);
}

export function matchesUserAddress(
  message: ParsedMessage,
  userEmails: string[],
) {
  const from = extractEmailAddress(message.headers.from).toLowerCase();
  return userEmails.some((email) => email.toLowerCase() === from);
}
