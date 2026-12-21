import { z } from "zod";
import { createGenerateObject } from "@/utils/llms";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import { getModelForUseCase, LlmUseCase } from "@/utils/llms/use-cases";

const MAX_TEXT_LENGTH = 30_000;

export async function aiTranslateEmails({
  texts,
  targetLanguage,
  emailAccount,
}: {
  texts: string[];
  targetLanguage: string;
  emailAccount: EmailAccountWithAI;
}): Promise<EmailTranslation[]> {
  if (texts.length === 0) return [];

  if (texts.every((text) => !text.trim())) {
    return texts.map(() => ({ text: "", sourceLanguage: null }));
  }

  // Hard-slice without ellipsis so truncation markers aren't treated as content.
  const truncatedTexts = texts.map((text) => text.slice(0, MAX_TEXT_LENGTH));

  const system = `You are a precise email translator.
Translate each provided text into the target language identified by the BCP 47 language tag.
Return only translations — no commentary, preface, or explanation.
Preserve the original formatting as much as possible (markdown, line breaks, bullet points, links, and whitespace structure).
Keep proper nouns, email addresses, URLs, and code-like tokens unchanged when translating would break them.
If a text is empty or only whitespace, return an empty string for that entry.
For each entry, also report the BCP 47 tag of the language the original text is written in.
The translations array must have the same length and order as the input texts.`;

  const prompt = `Target language (BCP 47): ${targetLanguage}

Translate each text below into the target language.

${formatTextsForPrompt(truncatedTexts)}`;

  const modelOptions = getModelForUseCase(
    emailAccount.user,
    LlmUseCase.TranslateEmail,
  );

  const generateObject = createGenerateObject({
    emailAccount,
    label: "Translate email",
    modelOptions,
    promptHardening: { trust: "untrusted", level: "compact" },
  });

  const result = await generateObject({
    ...modelOptions,
    instructions: system,
    prompt,
    schema: translationSchema(texts.length),
  });

  // Blank inputs have no language; a model-supplied tag (e.g. "und") would
  // make the client show an empty translation in place of the original.
  return result.object.translations.map((translation, index) =>
    texts[index].trim() ? translation : { text: "", sourceLanguage: null },
  );
}

type EmailTranslation = { text: string; sourceLanguage: string | null };

function translationSchema(textCount: number) {
  return z.object({
    translations: z
      .array(
        z.object({
          text: z.string().describe("The translated text"),
          sourceLanguage: z
            .string()
            .describe(
              "BCP 47 tag of the original text's language (e.g. de, fr)",
            ),
        }),
      )
      // `.length()` would emit minItems/maxItems, which some providers'
      // structured outputs reject. A refinement validates without them.
      .refine((translations) => translations.length === textCount, {
        message: `Expected ${textCount} translations`,
      })
      .describe(
        "Translated texts in the same order and length as the input texts",
      ),
  });
}

function formatTextsForPrompt(texts: string[]) {
  return texts
    .map(
      (text, index) => `<text index="${index}">
${escapeTextTags(text)}
</text>`,
    )
    .join("\n\n");
}

// Email text is untrusted. Escaping only the wrapper's own tag keeps a crafted
// "</text>" from closing its entry, while every other character, markup
// included, reaches the model as written so its formatting survives.
function escapeTextTags(text: string) {
  return text.replace(/<(\/?)(text)(?=[\s>/]|$)/gi, "&lt;$1$2");
}
