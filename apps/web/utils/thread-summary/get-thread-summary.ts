import {
  aiSummarizeThread,
  cleanSummary,
} from "@/utils/ai/thread-summary/summarize-thread";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import { getEmailForLLM } from "@/utils/get-email-from-message";
import { GmailLabel } from "@/utils/gmail/label";
import { assertHasAiAccess } from "@/utils/premium/limits";
import prisma from "@/utils/prisma";
import { isThreadSummaryEligible } from "@/utils/thread-summary/eligibility";
import { getEmailAccountWithAi } from "@/utils/user/get";

// The model sees the latest messages only; earlier ones are usually quoted in
// them anyway, and a long thread must not cost more with every reply.
const MAX_MESSAGES = 15;
const MAX_CHARS_PER_MESSAGE = 3000;

export type ThreadSummaryResult =
  | {
      status: "ready";
      summary: string;
      lastMessageId: string;
      /** False when the model was called for this request. */
      cached: boolean;
    }
  | { status: "skipped"; reason: "short" };

/**
 * Auto Summarize's one line for a conversation, shared by the reader's server
 * action and the MCP summarize_thread tool. A summary is stored per thread with
 * the id of the newest message it covers, so the model only runs again once a
 * new message arrives. A conversation judged too short to summarize on open is
 * stored too, with no summary, so opening it again needs no mailbox read.
 *
 * The Auto Summarize setting is not checked here: the reader only asks while
 * the setting of the screen it shows is on, which in the All accounts view can
 * be another account than the thread's.
 */
export async function getThreadSummary({
  emailAccountId,
  emailProvider,
  threadId,
  knownLastMessageId,
  automatic,
}: {
  emailAccountId: string;
  emailProvider: EmailProvider;
  threadId: string;
  /** The newest message the caller shows; a matching summary skips the mailbox read. */
  knownLastMessageId?: string;
  /**
   * The reader asking on open: skips short conversations. An explicit request
   * summarizes any thread.
   */
  automatic: boolean;
}): Promise<ThreadSummaryResult> {
  const emailAccount = await getEmailAccountWithAi({ emailAccountId });
  if (!emailAccount) throw new SafeError("Email account not found");

  await assertHasAiAccess({
    userId: emailAccount.userId,
    hasUserApiKey: !!emailAccount.user.aiApiKey,
  });

  const stored = await prisma.threadSummary.findUnique({
    where: { emailAccountId_threadId: { emailAccountId, threadId } },
    select: { summary: true, lastMessageId: true },
  });
  const fromStore = (lastMessageId: string) =>
    stored?.lastMessageId === lastMessageId
      ? storedResult(stored, automatic)
      : undefined;

  const known = knownLastMessageId && fromStore(knownLastMessageId);
  if (known) return known;

  const thread = await emailProvider.getThread(threadId);
  const messages = thread.messages
    .filter((message) => !message.labelIds?.includes(GmailLabel.DRAFT))
    .sort((a, b) => getMessageTimestamp(a) - getMessageTimestamp(b));
  const lastMessage = messages.at(-1);
  if (!lastMessage) throw new SafeError("Thread not found");

  const current = fromStore(lastMessage.id);
  if (current) return current;

  const recent = messages.slice(-MAX_MESSAGES).map((message) =>
    getEmailForLLM(message, {
      maxLength: MAX_CHARS_PER_MESSAGE,
      extractReply: true,
    }),
  );
  if (
    automatic &&
    !isThreadSummaryEligible({
      messageCount: messages.length,
      longestBodyLength: Math.max(
        ...recent.map((message) => message.content.length),
      ),
    })
  ) {
    await storeSummary({
      emailAccountId,
      threadId,
      lastMessageId: lastMessage.id,
      summary: null,
    });
    return { status: "skipped", reason: "short" };
  }

  const summary = await aiSummarizeThread({ emailAccount, messages: recent });
  await storeSummary({
    emailAccountId,
    threadId,
    lastMessageId: lastMessage.id,
    summary,
  });

  return {
    status: "ready",
    summary,
    lastMessageId: lastMessage.id,
    cached: false,
  };
}

/**
 * A stored row answers when it covers the newest message: with its summary, or
 * on open with "short" when none was made. An explicit request for a thread
 * stored as short goes on to the model.
 */
function storedResult(
  stored: { summary: string | null; lastMessageId: string },
  automatic: boolean,
): ThreadSummaryResult | undefined {
  if (stored.summary !== null)
    return {
      status: "ready",
      // Rows stored before cleanSummary existed may still open with a remark.
      summary: cleanSummary(stored.summary),
      lastMessageId: stored.lastMessageId,
      cached: true,
    };
  if (automatic) return { status: "skipped", reason: "short" };
  return;
}

async function storeSummary({
  emailAccountId,
  threadId,
  lastMessageId,
  summary,
}: {
  emailAccountId: string;
  threadId: string;
  lastMessageId: string;
  /** Null records that the conversation was too short to summarize on open. */
  summary: string | null;
}) {
  await prisma.threadSummary.upsert({
    where: { emailAccountId_threadId: { emailAccountId, threadId } },
    create: { emailAccountId, threadId, lastMessageId, summary },
    update: { lastMessageId, summary },
  });
}
