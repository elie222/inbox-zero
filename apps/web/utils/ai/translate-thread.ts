import { aiTranslateEmails } from "@/utils/ai/translate-email";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import { getConversationSubject } from "@/utils/email/subject";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import { emailToContent } from "@/utils/mail";
import { assertHasAiAccess } from "@/utils/premium/limits";
import { getEmailAccountWithAi } from "@/utils/user/get";

// Translates a conversation's subject and each message's own text. Shared by
// the mail screen's translate action and the MCP translate_thread tool.
export async function translateThreadMessages({
  emailAccountId,
  getEmailProvider,
  messageIds,
  targetLanguage,
  subject: conversationSubject,
  allowNoneFound = false,
}: {
  emailAccountId: string;
  // A factory, so a user without AI access is refused before any mailbox
  // connection is made.
  getEmailProvider: () => Promise<EmailProvider>;
  messageIds: string[];
  targetLanguage: string;
  /** The conversation's subject when the caller already knows it; otherwise
   * the subject is taken from the oldest of these messages. */
  subject?: string;
  /** Return every message as untranslated when the mailbox returned none of
   * them, instead of failing. For callers that translate a conversation in
   * batches and report the missing messages. */
  allowNoneFound?: boolean;
}) {
  const emailAccount = await getEmailAccountWithAi({ emailAccountId });
  if (!emailAccount) throw new SafeError("Email account not found");

  await assertHasAiAccess({
    userId: emailAccount.userId,
    hasUserApiKey: !!emailAccount.user.aiApiKey,
  });

  const emailProvider = await getEmailProvider();
  const messages = await emailProvider.getMessagesBatch(messageIds);
  if (!messages.length && !allowNoneFound)
    throw new SafeError("Email not found");

  const subject =
    conversationSubject ??
    getConversationSubject(
      [...messages].sort(
        (a, b) => getMessageTimestamp(a) - getMessageTimestamp(b),
      ),
    ) ??
    "";
  const [subjectTranslation, ...messageTranslations] = await aiTranslateEmails({
    texts: [
      subject,
      // Quoted history repeats earlier messages, which get their own
      // translation, so only each message's new text is sent.
      ...messages.map((message) =>
        emailToContent(message, { maxLength: 0, extractReply: true }),
      ),
    ],
    targetLanguage,
    emailAccount,
  });

  const translationsById = new Map(
    messages.map((message, index) => [message.id, messageTranslations[index]]),
  );

  return {
    subject: subjectTranslation.text,
    // Messages the provider didn't return come back untranslated, so the
    // client records them as handled instead of re-requesting them forever.
    messages: messageIds.map((id) => ({
      id,
      ...(translationsById.get(id) ?? { text: "", sourceLanguage: null }),
    })),
    // A blank message also translates to "", so callers that report what was
    // translated need the IDs the provider did not return.
    missingIds: messageIds.filter((id) => !translationsById.has(id)),
  };
}
