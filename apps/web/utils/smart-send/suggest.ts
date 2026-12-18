import { createHash } from "node:crypto";
import { mapWithConcurrency } from "@/utils/async";
import { canonicalizeEmailAddress, extractEmailAddresses } from "@/utils/email";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { redis } from "@/utils/redis";
import {
  recommendSendTime,
  SMART_SEND_MIN_SAMPLES,
  type SmartSendSuggestion,
} from "@/utils/smart-send/recommend";

// Reads, from the user's own mailbox, when each recipient has written to the
// user, and caches the times per contact so a recipient is read from the
// provider at most once every few days. Nothing leaves the mailbox: no model
// and no outside service sees these times.
//
// The read is headers only (getMessageTimesFromSender) and bounded: the first
// SMART_SEND_MAX_RECIPIENTS recipients, HISTORY_MESSAGES_PER_CONTACT messages
// each, so an uncached first open costs at most 5 list calls and 100
// metadata reads on Gmail, or 5 requests on Outlook.

export const SMART_SEND_MAX_RECIPIENTS = 5;
export const HISTORY_MESSAGES_PER_CONTACT = 20;
const HISTORY_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;
const HISTORY_CACHE_TTL_SECONDS = 3 * 24 * 60 * 60;
const HISTORY_CONCURRENCY = 3;

/** Recipient addresses from To, Cc and Bcc headers, without the user's own. */
export function getSmartSendContacts(
  recipients: readonly string[],
  ownerEmail: string,
) {
  const owner = canonicalizeEmailAddress(ownerEmail);
  const contacts = new Set<string>();
  for (const header of recipients) {
    for (const address of extractEmailAddresses(header)) {
      const contact = address.toLowerCase();
      if (contact && contact !== owner) contacts.add(contact);
    }
  }
  return [...contacts].slice(0, SMART_SEND_MAX_RECIPIENTS);
}

/**
 * When one contact wrote to the user. Replies (messages answering another)
 * are preferred; when there are too few, every message from them counts.
 */
export async function readContactReplyTimes({
  provider,
  contact,
  now,
}: {
  provider: Pick<EmailProvider, "getMessageTimesFromSender">;
  contact: string;
  now: Date;
}) {
  const messages = await provider.getMessageTimesFromSender({
    senderEmail: contact,
    maxResults: HISTORY_MESSAGES_PER_CONTACT,
    after: new Date(now.getTime() - HISTORY_WINDOW_MS),
  });
  const fromContact = messages.filter(
    (message) => canonicalizeEmailAddress(message.from) === contact,
  );
  const replies = fromContact.filter((message) => message.isReply);
  const chosen =
    replies.length >= SMART_SEND_MIN_SAMPLES ? replies : fromContact;
  return chosen
    .map((message) => message.timestamp)
    .filter((timestamp) => timestamp > 0);
}

export function getSmartSendCacheKey(emailAccountId: string, contact: string) {
  // Hashed so the cache holds no addresses.
  const digest = createHash("sha256").update(contact).digest("hex");
  return `smart-send:v1:${emailAccountId}:${digest.slice(0, 32)}`;
}

async function getContactReplyTimes({
  emailAccountId,
  contact,
  getProvider,
  now,
  logger,
}: {
  emailAccountId: string;
  contact: string;
  getProvider: () => Promise<EmailProvider>;
  now: Date;
  logger: Logger;
}) {
  const key = getSmartSendCacheKey(emailAccountId, contact);
  try {
    const cached = await redis.get<number[]>(key);
    if (Array.isArray(cached)) return cached;
  } catch (error) {
    logger.warn("Could not read cached Smart Send history", { error });
  }
  const times = await readContactReplyTimes({
    provider: await getProvider(),
    contact,
    now,
  });
  try {
    await redis.set(key, times, { ex: HISTORY_CACHE_TTL_SECONDS });
  } catch (error) {
    logger.warn("Could not cache Smart Send history", { error });
  }
  return times;
}

/**
 * The shared helper behind the composer's Smart Send, its API route and the
 * get_smart_send_time MCP tool.
 */
export async function getSmartSendSuggestion({
  emailAccountId,
  recipients,
  timeZone,
  logger,
  now = new Date(),
}: {
  emailAccountId: string;
  recipients: readonly string[];
  /** IANA time zone for the working hours; the account's own by default. */
  timeZone?: string | null;
  logger: Logger;
  now?: Date;
}): Promise<SmartSendSuggestion & { contacts: string[] }> {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      email: true,
      timezone: true,
      account: { select: { provider: true } },
    },
  });
  if (!emailAccount) throw new SafeError("Email account not found");
  const contacts = getSmartSendContacts(recipients, emailAccount.email);
  if (!contacts.length)
    throw new SafeError("Add a recipient to get a Smart Send time.");

  let provider: Promise<EmailProvider> | undefined;
  const getProvider = () => {
    provider ??= createEmailProvider({
      emailAccountId,
      provider: emailAccount.account.provider,
      logger,
    });
    return provider;
  };
  const perContact = await mapWithConcurrency(
    contacts,
    HISTORY_CONCURRENCY,
    (contact) =>
      getContactReplyTimes({
        emailAccountId,
        contact,
        getProvider,
        now,
        logger,
      }),
  );
  const suggestion = recommendSendTime({
    timestamps: perContact.flat(),
    recipientCount: contacts.length,
    now,
    timeZone: timeZone || emailAccount.timezone,
  });
  return { ...suggestion, contacts };
}
