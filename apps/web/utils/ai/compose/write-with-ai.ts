import { z } from "zod";
import { aiExtractRelevantKnowledge } from "@/utils/ai/knowledge/extract";
import { getEmailListPrompt, getTodayForLLM } from "@/utils/ai/helpers";
import { buildDraftReplyModelContext } from "@/utils/ai/reply/draft-reply";
import { sortByInternalDate } from "@/utils/date";
import { renderEmailTextWithSafeLinks } from "@/utils/email/render-safe-links";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import { getEmailForLLM } from "@/utils/get-email-from-message";
import { createGenerateObject } from "@/utils/llms";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import { getModelForUseCase, LlmUseCase } from "@/utils/llms/use-cases";
import type { Logger } from "@/utils/logger";
import { assertHasAiAccess } from "@/utils/premium/limits";
import { WRITE_WITH_AI_MAX_DRAFT_LENGTH } from "@/utils/ai/compose/write-with-ai.constants";
import prisma from "@/utils/prisma";
import {
  getCachedWriteWithAi,
  saveWriteWithAi,
} from "@/utils/redis/ai-compose";
import type { EmailForLLM, ParsedMessage } from "@/utils/types";
import { getEmailAccountWithAi, getWritingStyle } from "@/utils/user/get";

// Superhuman's Write with AI (Cmd+J in a draft): the user types an instruction
// such as "write a reply that says yes", "make it shorter" or "translate to
// German", and the model writes or rewrites the draft in the user's voice.
// The server action and any other caller share writeWithAi.

const MAX_THREAD_MESSAGES = 10;

export type WriteWithAiTarget = "selection" | "body";

export type WriteWithAiResult = {
  text: string;
  html: string;
  /** What the result replaces in the composer. */
  target: WriteWithAiTarget;
  cached: boolean;
};

const systemPrompt = `You write and edit emails as the user, in their voice, inside their email composer. The user reviews the result before anything is sent.

Follow the user's instruction. It can ask you to write a new message or reply from scratch, change the current draft (shorter, longer, friendlier, more formal, fix grammar, add a point), or translate it.

When <selected_text> is given, the instruction applies to that selection only: return just the replacement for the selected text, keeping it fitting into the surrounding <current_draft>.
Otherwise return the complete new message body, which replaces <current_draft> entirely. Keep what the user wrote unless the instruction asks to change it.

When there is an email thread, the message is a reply to its latest email. Use the thread for context and facts, do not repeat back what the sender said, and do not invent facts the thread or the provided context does not support.
Write in the language of the current draft, or of the latest email when the draft is empty, unless the instruction asks for another language.
Do not write a subject line. Do not add a signature, sign-off name or contact block when the context says a signature is configured.
Never use placeholders such as [Name]. Don't mention that you're an AI.
Return plain text only, without HTML. If a clickable link is necessary, use a markdown link like [Label](https://example.com). Separate paragraphs with a blank line.`;

const resultSchema = z.object({
  text: z
    .string()
    .describe(
      "The replacement text: the new selection when selected_text was given, otherwise the complete new message body.",
    ),
});

export async function aiWriteWithAi({
  emailAccount,
  instruction,
  draftText,
  selectedText,
  threadMessages,
  context,
  currentDate = new Date(),
}: {
  emailAccount: EmailAccountWithAI;
  instruction: string;
  draftText: string;
  selectedText: string;
  threadMessages: EmailForLLM[];
  context: string;
  currentDate?: Date;
}): Promise<string> {
  const modelOptions = getModelForUseCase(
    emailAccount.user,
    LlmUseCase.WriteWithAi,
  );
  const generateObject = createGenerateObject({
    emailAccount,
    label: "Write with AI",
    modelOptions,
    promptHardening: { trust: "untrusted", level: "full" },
  });

  const result = await generateObject({
    ...modelOptions,
    instructions: systemPrompt,
    prompt: buildWriteWithAiPrompt({
      emailAccountEmail: emailAccount.email,
      instruction,
      draftText,
      selectedText,
      threadMessages,
      context,
      currentDate,
    }),
    schema: resultSchema,
  });

  return result.object.text.trim();
}

export function buildWriteWithAiPrompt({
  emailAccountEmail,
  instruction,
  draftText,
  selectedText,
  threadMessages,
  context,
  currentDate,
}: {
  emailAccountEmail: string;
  instruction: string;
  draftText: string;
  selectedText: string;
  threadMessages: EmailForLLM[];
  context: string;
  currentDate: Date;
}) {
  const thread = threadMessages.length
    ? `The email thread this message replies to (oldest to newest):
<thread>
${getEmailListPrompt({ messages: threadMessages, messageMaxLength: 3000 })}
</thread>
`
    : "This is a new message, not a reply.\n";

  return `${context.trim()}

${thread}
<current_draft>
${draftText.trim() || "(empty)"}
</current_draft>
${selectedText.trim() ? `\n<selected_text>\n${selectedText.trim()}\n</selected_text>\n` : ""}
<instruction>
${instruction.trim()}
</instruction>

${getTodayForLLM(currentDate)}
You are writing as ${emailAccountEmail}.`;
}

/**
 * Plain model text as composer HTML. Text is escaped and only safe links
 * survive; the editor sanitizes the result again on insert. A one-paragraph
 * replacement for a selection stays inline so it does not split the line.
 */
export function writeWithAiTextToHtml(
  text: string,
  {
    target,
    allowHiddenLinks,
  }: { target: WriteWithAiTarget; allowHiddenLinks: boolean },
) {
  const paragraphs = text
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) =>
      renderEmailTextWithSafeLinks(paragraph, { allowHiddenLinks }).replace(
        /\n/g,
        "<br>",
      ),
    );
  if (!paragraphs.length) return "";
  if (target === "selection" && paragraphs.length === 1) return paragraphs[0];
  return paragraphs
    .map((paragraph) => `<div>${paragraph}</div>`)
    .join("<div><br></div>");
}

export async function writeWithAi({
  emailAccountId,
  emailProvider,
  instruction,
  draftText = "",
  selectedText = "",
  threadId,
  logger,
}: {
  emailAccountId: string;
  emailProvider: EmailProvider | null;
  instruction: string;
  draftText?: string;
  selectedText?: string;
  threadId?: string;
  logger: Logger;
}): Promise<WriteWithAiResult> {
  const trimmedInstruction = instruction.trim();
  if (!trimmedInstruction) throw new SafeError("Say what to write");

  const emailAccount = await getEmailAccountWithAi({ emailAccountId });
  if (!emailAccount) throw new SafeError("Email account not found");
  await assertHasAiAccess({
    userId: emailAccount.userId,
    hasUserApiKey: !!emailAccount.user.aiApiKey,
  });

  const target: WriteWithAiTarget = selectedText.trim() ? "selection" : "body";
  const threadMessages =
    threadId && emailProvider
      ? await getThreadContext(emailProvider, threadId)
      : [];

  const settings = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      learnedWritingStyle: true,
      signature: true,
      allowHiddenAiDraftLinks: true,
    },
  });
  const allowHiddenLinks = settings?.allowHiddenAiDraftLinks ?? false;

  const request = {
    instruction: trimmedInstruction,
    draftText: draftText.trim(),
    selectedText: selectedText.trim(),
    threadId: threadId ?? null,
    latestMessageId: threadMessages.at(-1)?.id ?? null,
  };
  const cachedText = await getCachedWriteWithAi({
    emailAccountId,
    request,
  }).catch(() => null);
  if (cachedText) {
    return {
      text: cachedText,
      html: writeWithAiTextToHtml(cachedText, { target, allowHiddenLinks }),
      target,
      cached: true,
    };
  }

  const llmMessages = threadMessages.map((message, index) =>
    getEmailForLLM(message, {
      maxLength: index === threadMessages.length - 1 ? 3000 : 800,
      extractReply: true,
      removeForwarded: false,
      includeLinkUrls: true,
    }),
  );

  const knowledgeBase = await prisma.knowledge.findMany({
    where: { emailAccountId },
    orderBy: { updatedAt: "desc" },
  });
  const [knowledge, writingStyle] = await Promise.all([
    aiExtractRelevantKnowledge({
      knowledgeBase,
      emailContent: [
        trimmedInstruction,
        draftText,
        llmMessages.at(-1)?.content ?? "",
      ]
        .filter(Boolean)
        .join("\n\n")
        .slice(0, 10_000),
      emailAccount,
      logger,
    }),
    getWritingStyle({ emailAccountId }),
  ]);

  const context = buildDraftReplyModelContext({
    emailAccount,
    knowledgeBaseContent: knowledge?.relevantContent || null,
    replyMemoryContent: null,
    emailHistorySummary: null,
    emailHistoryContext: null,
    senderReplyExamples: null,
    calendarAvailability: null,
    writingStyle,
    learnedWritingStyle: settings?.learnedWritingStyle ?? null,
    mcpContext: null,
    meetingContext: null,
    recordedMeetingContext: null,
    attachmentContext: null,
    hasConfiguredSignature: !!settings?.signature?.trim(),
  });

  const text = await aiWriteWithAi({
    emailAccount,
    instruction: trimmedInstruction,
    draftText: draftText.slice(0, WRITE_WITH_AI_MAX_DRAFT_LENGTH),
    selectedText,
    threadMessages: llmMessages,
    context,
  });
  if (!text) throw new SafeError("The AI returned nothing. Try again.");

  await saveWriteWithAi({ emailAccountId, request, text }).catch((error) => {
    logger.warn("Failed to cache Write with AI result", { error });
  });

  return {
    text,
    html: writeWithAiTextToHtml(text, { target, allowHiddenLinks }),
    target,
    cached: false,
  };
}

async function getThreadContext(
  emailProvider: EmailProvider,
  threadId: string,
): Promise<ParsedMessage[]> {
  const messages = await emailProvider.getThreadMessages(threadId);
  return messages
    .filter((message) => !message.labelIds?.includes("DRAFT"))
    .sort(sortByInternalDate("asc"))
    .slice(-MAX_THREAD_MESSAGES);
}
