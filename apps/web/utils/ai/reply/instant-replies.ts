import { z } from "zod";
import {
  getEmailListPrompt,
  getTodayForLLM,
  getUserAboutPrompt,
  getWritingStylePrompt,
} from "@/utils/ai/helpers";
import { sortByInternalDate } from "@/utils/date";
import { extractEmailAddress, extractEmailAddresses } from "@/utils/email";
import { getSendAsEmails, isSentByUser } from "@/utils/email/send-as";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import { getEmailForLLM } from "@/utils/get-email-from-message";
import { createGenerateObject } from "@/utils/llms";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import { getModelForUseCase, LlmUseCase } from "@/utils/llms/use-cases";
import type { Logger } from "@/utils/logger";
import { assertHasAiAccess } from "@/utils/premium/limits";
import prisma from "@/utils/prisma";
import {
  getCachedInstantReplies,
  saveInstantReplies,
} from "@/utils/redis/ai-compose";
import type { EmailForLLM, ParsedMessage } from "@/utils/types";
import { getEmailAccountWithAi } from "@/utils/user/get";

// Superhuman's Instant Reply: three short replies offered under an open
// conversation whose latest message is from someone else and asks for an
// answer. Generated lazily when a conversation is opened (never from a
// webhook) and cached per message, so each message reaches the model once.

export const INSTANT_REPLY_COUNT = 3;
const MAX_THREAD_MESSAGES = 6;
const MAX_SUGGESTION_LENGTH = 300;

export type InstantReplySkipReason =
  | "no_messages"
  | "sent_by_user"
  | "draft_exists"
  | "user_only_cc"
  | "automated"
  | "no_reply_needed";

export type ReplySuggestions = {
  threadId: string;
  /** The message the suggestions answer. */
  messageId: string | null;
  suggestions: string[];
  /** Why there are no suggestions, when there are none. */
  skipReason: InstantReplySkipReason | null;
  cached: boolean;
};

const AUTOMATED_SENDER_PATTERN =
  /^(?:no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounce[s]?|notifications?|alerts?|news(?:letter)?)(?:[+._-].*)?@/i;

/**
 * Cheap checks run before any model call: the conversation must end with a
 * message from someone else, addressed to the user, that a person can answer.
 */
export function getInstantReplySkipReason({
  messages,
  userEmails,
  provider,
}: {
  messages: ParsedMessage[];
  userEmails: string[];
  provider: Pick<EmailProvider, "isSentMessage">;
}): InstantReplySkipReason | null {
  if (messages.some((message) => message.labelIds?.includes("DRAFT")))
    return "draft_exists";
  const latest = messages.at(-1);
  if (!latest) return "no_messages";
  if (isSentByUser({ message: latest, userEmails, provider }))
    return "sent_by_user";

  const ownEmails = new Set(userEmails.map((email) => email.toLowerCase()));
  const isOwn = (email: string) => ownEmails.has(email.toLowerCase());
  const addressed = extractEmailAddresses(latest.headers.to ?? "").some(isOwn);
  const copied = extractEmailAddresses(latest.headers.cc ?? "").some(isOwn);
  if (copied && !addressed) return "user_only_cc";

  if (isAutomatedMessage(latest)) return "automated";
  return null;
}

export function isAutomatedMessage(message: ParsedMessage) {
  if (message.headers["list-unsubscribe"]) return true;
  const sender = extractEmailAddress(
    message.headers["reply-to"] || message.headers.from,
  );
  if (AUTOMATED_SENDER_PATTERN.test(sender)) return true;
  return Boolean(
    message.attachments?.some(
      (attachment) =>
        attachment.mimeType?.toLowerCase().startsWith("text/calendar") ||
        attachment.filename?.toLowerCase().endsWith(".ics"),
    ),
  );
}

const systemPrompt = `You suggest quick replies the user can send to the latest email in a thread, in the user's own voice.

First decide whether the latest email expects an answer from the user: a question, a request, an invitation, or something a person would normally acknowledge. Automated notices, receipts, newsletters, FYIs that need nothing back, and messages that only thank the user do not.

If it expects an answer, write exactly ${INSTANT_REPLY_COUNT} short, distinct replies the user could plausibly send: each one or two sentences, and together covering the different reasonable answers (for example yes, no, and a request for more time or detail). Each reply must stand alone as the whole email body.
Write in the language of the latest email. Do not add a greeting line with a placeholder name, a sign-off with a name, or a signature. Never use placeholders such as [time] or [Name]. Do not invent facts, dates or commitments the user has not made; when a reply needs a detail the user must decide, keep it general.
Return plain text only.`;

const suggestionsSchema = z.object({
  needsReply: z
    .boolean()
    .describe("Whether the latest email expects an answer from the user."),
  replies: z
    .array(z.string())
    .describe(
      `Exactly ${INSTANT_REPLY_COUNT} short replies when needsReply is true, otherwise an empty array.`,
    ),
});

export async function aiGenerateInstantReplies({
  emailAccount,
  messages,
  writingStyle,
  currentDate = new Date(),
}: {
  emailAccount: EmailAccountWithAI;
  messages: EmailForLLM[];
  writingStyle: string | null;
  currentDate?: Date;
}): Promise<{ needsReply: boolean; suggestions: string[] }> {
  const modelOptions = getModelForUseCase(
    emailAccount.user,
    LlmUseCase.InstantReply,
  );
  const generateObject = createGenerateObject({
    emailAccount,
    label: "Instant reply",
    modelOptions,
    promptHardening: { trust: "untrusted", level: "compact" },
  });

  const result = await generateObject({
    ...modelOptions,
    instructions: systemPrompt,
    prompt: `${getUserAboutPrompt(emailAccount.about)}
${getWritingStylePrompt(writingStyle)}
The email thread (oldest to newest):
<thread>
${getEmailListPrompt({ messages, messageMaxLength: 2000 })}
</thread>

${getTodayForLLM(currentDate)}
You are writing as ${emailAccount.email}.`,
    schema: suggestionsSchema,
  });

  const suggestions = normalizeSuggestions(result.object.replies);
  return {
    needsReply: result.object.needsReply && suggestions.length > 0,
    suggestions: result.object.needsReply ? suggestions : [],
  };
}

export function normalizeSuggestions(replies: string[]) {
  const seen = new Set<string>();
  const suggestions: string[] = [];
  for (const reply of replies) {
    const text = reply
      .replace(/\r\n?/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, MAX_SUGGESTION_LENGTH)
      .trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    suggestions.push(text);
    if (suggestions.length === INSTANT_REPLY_COUNT) break;
  }
  return suggestions;
}

/**
 * Suggestions for the latest message of a thread. Shared by the mail screen's
 * server action and the MCP get_reply_suggestions tool.
 */
export async function getReplySuggestions({
  emailAccountId,
  emailProvider,
  threadId,
  logger,
}: {
  emailAccountId: string;
  emailProvider: EmailProvider;
  threadId: string;
  logger: Logger;
}): Promise<ReplySuggestions> {
  const emailAccount = await getEmailAccountWithAi({ emailAccountId });
  if (!emailAccount) throw new SafeError("Email account not found");
  await assertHasAiAccess({
    userId: emailAccount.userId,
    hasUserApiKey: !!emailAccount.user.aiApiKey,
  });

  const [threadMessages, sendAsEmails] = await Promise.all([
    emailProvider
      .getThreadMessages(threadId)
      .then((messages) => messages.sort(sortByInternalDate("asc"))),
    getSendAsEmails({
      provider: emailProvider,
      userEmail: emailAccount.email,
      logger,
    }),
  ]);
  const latest = threadMessages
    .filter((message) => !message.labelIds?.includes("DRAFT"))
    .at(-1);
  const none = (
    skipReason: InstantReplySkipReason,
    cached = false,
  ): ReplySuggestions => ({
    threadId,
    messageId: latest?.id ?? null,
    suggestions: [],
    skipReason,
    cached,
  });

  const skipReason = getInstantReplySkipReason({
    messages: threadMessages,
    userEmails: [emailAccount.email, ...sendAsEmails],
    provider: emailProvider,
  });
  if (skipReason || !latest) return none(skipReason ?? "no_messages");

  const cached = await getCachedInstantReplies({
    emailAccountId,
    messageId: latest.id,
  }).catch(() => null);
  if (cached) {
    return cached.needsReply && cached.suggestions.length
      ? {
          threadId,
          messageId: latest.id,
          suggestions: cached.suggestions,
          skipReason: null,
          cached: true,
        }
      : none("no_reply_needed", true);
  }

  const settings = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { writingStyle: true, learnedWritingStyle: true },
  });
  const nonDraft = threadMessages
    .filter((message) => !message.labelIds?.includes("DRAFT"))
    .slice(-MAX_THREAD_MESSAGES);
  const { needsReply, suggestions } = await aiGenerateInstantReplies({
    emailAccount,
    messages: nonDraft.map((message, index) =>
      getEmailForLLM(message, {
        maxLength: index === nonDraft.length - 1 ? 2000 : 500,
        extractReply: true,
        removeForwarded: false,
      }),
    ),
    writingStyle:
      settings?.writingStyle?.trim() ||
      settings?.learnedWritingStyle?.trim() ||
      null,
  });

  await saveInstantReplies({
    emailAccountId,
    messageId: latest.id,
    value: { needsReply, suggestions },
  }).catch((error) => {
    logger.warn("Failed to cache instant replies", { error });
  });

  if (!needsReply) return none("no_reply_needed");
  return {
    threadId,
    messageId: latest.id,
    suggestions,
    skipReason: null,
    cached: false,
  };
}
