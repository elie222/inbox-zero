import { getUserInfoPrompt } from "@/utils/ai/helpers";
import { createGenerateText } from "@/utils/llms";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import { getModelForUseCase, LlmUseCase } from "@/utils/llms/use-cases";
import { stringifyEmail } from "@/utils/stringify-email";
import type { EmailForLLM } from "@/utils/types";

const MAX_CHARS_PER_MESSAGE = 3000;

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
Write in English unless the user information names another language for the user. Emails in German or any other language do not change this: translate.
Address the user as "you". Do not start with "This email" or "This thread", and do not describe the email ("discusses", "mentions"), state the content.
Leave out greetings, signatures, legal footers and quoted history.
Reply with that sentence and nothing else: no markdown, quotes or bullet characters, no label such as "Summary:", and never a description of what you did (not "Provided a summary of ...").`;

  const prompt = `<conversation>
${messages
  .map(
    (message, index) =>
      `<message index="${index}">\n${stringifyEmail(message, MAX_CHARS_PER_MESSAGE)}\n</message>`,
  )
  .join("\n")}
</conversation>

${getUserInfoPrompt({ emailAccount })}

Write the one sentence now, in English unless the user information above names another language for the user.`;

  const modelOptions = getModelForUseCase(
    emailAccount.user,
    LlmUseCase.ThreadSummary,
  );
  // Plain text, not a structured object: asked to fill a "summary" field,
  // some models describe their work ("Provided a one-sentence summary of
  // ...") instead of writing the summary.
  const generateText = createGenerateText({
    emailAccount,
    label: "Summarize thread",
    modelOptions,
    promptHardening: { trust: "untrusted", level: "compact" },
  });

  const result = await generateText({
    ...modelOptions,
    instructions: system,
    prompt,
  });

  return cleanSummary(firstLine(result.text));
}

// Some models open with a remark about the task ("Conversation summary line
// was provided; ...", "Summary: ...") before the sentence itself.
const LEADING_META =
  /^(?:(?:here is|here's)\s+(?:the|a|your)\s+)?(?:(?:conversation|thread|email)\s+)?summary(?:\s+line)?(?:\s+(?:was|is)\s+(?:provided|given|below|as follows))?\s*[:;,.\-–—]\s*/i;

function firstLine(text: string) {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

export function cleanSummary(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const cleaned = flat.replace(LEADING_META, "").trim();
  if (!cleaned) return flat;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}
