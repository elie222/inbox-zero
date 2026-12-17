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
Write in the language most of the conversation is written in.
Address the user as "you". Do not start with "This email" or "This thread", and do not describe the email ("discusses", "mentions"), state the content.
Leave out greetings, signatures, legal footers and quoted history.
Return plain text with no markdown, quotes or bullet characters.`;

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

  return result.object.summary.replace(/\s+/g, " ").trim();
}
