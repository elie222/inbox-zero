import { z } from "zod";
import { getUserInfoPrompt } from "@/utils/ai/helpers";
import { createGenerateObject } from "@/utils/llms";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import { getModelForUseCase, LlmUseCase } from "@/utils/llms/use-cases";
import { stringifyEmail } from "@/utils/stringify-email";
import type { EmailForLLM } from "@/utils/types";

const MAX_CHARS_PER_MESSAGE = 3000;

const schema = z.object({
  summary: z
    .string()
    .describe(
      "One sentence of at most 30 words on where the conversation stands",
    ),
});

/** Auto Summarize: one line on where a conversation stands. */
export async function aiSummarizeThread({
  emailAccount,
  messages,
}: {
  emailAccount: EmailAccountWithAI & { name?: string | null };
  /** Oldest first. */
  messages: EmailForLLM[];
}): Promise<string> {
  const system = `You summarize an email conversation for the person whose mailbox it is, shown as one line above the conversation.
Write a single sentence of at most 30 words that says where the conversation stands now: the outcome or latest position, and what, if anything, is being asked of the user.
Write in the user's language if the user information gives one, otherwise in English, whatever language the emails are in.
Address the user as "you". Do not start with "This email" or "This thread", and do not describe the email ("discusses", "mentions"), state the content.
Leave out greetings, signatures, legal footers and quoted history.
Return only the sentence itself, with no markdown, quotes or bullet characters. Never talk about the task, the summary or these instructions (no "Summary:", no "Here is", no "A summary line was provided").`;

  const prompt = `<conversation>
${messages
  .map(
    (message, index) =>
      `<message index="${index}">\n${stringifyEmail(message, MAX_CHARS_PER_MESSAGE)}\n</message>`,
  )
  .join("\n")}
</conversation>

${getUserInfoPrompt({ emailAccount })}`;

  const modelOptions = getModelForUseCase(
    emailAccount.user,
    LlmUseCase.ThreadSummary,
  );
  const generateObject = createGenerateObject({
    emailAccount,
    label: "Summarize thread",
    modelOptions,
    promptHardening: { trust: "untrusted", level: "compact" },
  });

  const result = await generateObject({
    ...modelOptions,
    instructions: system,
    prompt,
    schema,
  });

  return cleanSummary(result.object.summary);
}

// Some models open with a remark about the task ("Conversation summary line
// was provided; ...", "Summary: ...") before the sentence itself.
const LEADING_META =
  /^(?:(?:here is|here's)\s+(?:the|a|your)\s+)?(?:(?:conversation|thread|email)\s+)?summary(?:\s+line)?(?:\s+(?:was|is)\s+(?:provided|given|below|as follows))?\s*[:;,.\-–—]\s*/i;

export function cleanSummary(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const cleaned = flat.replace(LEADING_META, "").trim();
  if (!cleaned) return flat;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
