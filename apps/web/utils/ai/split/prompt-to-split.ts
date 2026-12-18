import { z } from "zod";
import { isMicrosoftProvider } from "@/utils/email/provider-types";
import { MailSplitFilterKind } from "@/generated/prisma/enums";
import { createGenerateObject } from "@/utils/llms";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import { getModelForUseCase, LlmUseCase } from "@/utils/llms/use-cases";
import {
  isValidSubjectFilter,
  MAX_SPLIT_FILTERS,
  type MailSplitFilterDraft,
} from "@/utils/split-inbox/split-filters";
import { senderFilterSchema } from "@/utils/split-inbox/sender-filter";
import { OLDER_THAN_OPTIONS } from "@/utils/split-inbox/split-query";

export type SplitPromptOption = {
  id: string;
  name: string;
  kind: "LABEL" | "CATEGORY";
  value: string;
};

// Flat rather than a discriminated union: model-facing schemas travel better
// across providers when the root and its rows stay plain objects.
const promptToSplitSchema = z.object({
  reasoning: z
    .string()
    .describe("One short sentence explaining the conditions you chose"),
  name: z
    .string()
    .nullable()
    .describe("A short tab name, at most three words. Null if unsure."),
  matchAll: z
    .boolean()
    .describe(
      "True when mail must meet every condition, false when meeting any one of them is enough",
    ),
  conditions: z
    .array(
      z.object({
        kind: z
          .enum([
            "UNREAD",
            "STARRED",
            "LABEL",
            "CATEGORY",
            "FROM",
            "TO",
            "CC",
            "SUBJECT",
            "OLDER_THAN",
          ])
          .describe("Which kind of condition this row is"),
        optionId: z
          .string()
          .nullable()
          .describe(
            "For LABEL and CATEGORY: the id of one of the listed options. Null for every other kind.",
          ),
        address: z
          .string()
          .nullable()
          .describe(
            "For FROM, TO and CC: an email address, or @domain.com for a whole domain. Null for every other kind.",
          ),
        text: z
          .string()
          .nullable()
          .describe(
            "For SUBJECT: the words the subject contains, without quotes. Null for every other kind.",
          ),
        age: z
          .string()
          .nullable()
          .describe(
            `For OLDER_THAN: one of ${OLDER_THAN_OPTIONS.map((o) => o.value).join(", ")}. Null for every other kind.`,
          ),
      }),
    )
    .max(MAX_SPLIT_FILTERS)
    .describe("The conditions that define this split. Empty when none fit."),
});

export type PromptToSplitFiltersResult = {
  filters: MailSplitFilterDraft[];
  name: string | null;
  matchAll: boolean;
};

export async function aiPromptToSplitFilters({
  emailAccount,
  prompt,
  options,
  senders,
}: {
  emailAccount: EmailAccountWithAI;
  prompt: string;
  options: SplitPromptOption[];
  senders: string[];
}): Promise<PromptToSplitFiltersResult> {
  const supportsStarred = !isMicrosoftProvider(emailAccount.account.provider);
  const system = `You turn a description of an inbox split into a set of filter conditions.

A split is a tab in the mail client showing a slice of the inbox. The reader reviews and edits your conditions before the split is saved, so prefer a small, obviously-correct set over a clever one.

Condition kinds:
- UNREAD — mail the reader has not opened
${supportsStarred ? "- STARRED — mail the reader starred" : "- STARRED is unavailable for this account. Do not return this condition."}
- LABEL — one of the reader's labels, chosen by optionId from <options>
- CATEGORY — one of the provider categories, chosen by optionId from <options>
- FROM — mail from an email address or @domain.com
- TO — mail sent to an email address or @domain.com, in To or Cc
- CC — mail with an email address or @domain.com in Cc only
- SUBJECT — mail whose subject contains the given words
- OLDER_THAN — mail older than 3d, 1w or 1m

Instructions:
- Match LABEL and CATEGORY options by their everyday meaning, including descriptions of the mail that belongs in them; the reader need not use the exact label name. Use a clear semantic fit, but never invent an id or select an unrelated option just to return something.
- For a sender the description names, use FROM; for a recipient, use TO; use CC only when the description says copied or cc. Use SUBJECT only when the description names words in the subject line. <senders> lists people the reader corresponds with; use one of those addresses when the description names a person, otherwise use an explicit email address or domain from the description. Write a domain as @domain.com. Do not guess addresses.
- Return an empty list of conditions when the description names something none of these kinds can express. An empty list is a better answer than a wrong filter.
- Set matchAll false only when the description asks for alternatives ("X or Y"). Default to true.
- The name must describe everything the split will show, not just one condition.`;

  const userPrompt = `<options>
${options.map((option) => `- id: ${option.id} | name: ${option.name} | type: ${option.kind === "CATEGORY" ? "category" : "label"}`).join("\n") || "(none)"}
</options>

<senders>
${senders.join("\n") || "(none)"}
</senders>

<description>
${prompt}
</description>`;

  const modelOptions = getModelForUseCase(
    emailAccount.user,
    LlmUseCase.PromptToSplit,
  );

  const generateObject = createGenerateObject({
    emailAccount,
    label: "Prompt to split",
    modelOptions,
    promptHardening: { trust: "trusted" },
  });

  const result = await generateObject({
    ...modelOptions,
    instructions: system,
    prompt: userPrompt,
    schema: promptToSplitSchema,
  });

  const filters = promptConditionsToFilters(result.object.conditions, options);
  const allConditionsSupported =
    filters.length === result.object.conditions.length &&
    (supportsStarred ||
      filters.every((filter) => filter.kind !== MailSplitFilterKind.STARRED));
  return {
    name: result.object.name,
    matchAll: result.object.matchAll,
    filters: allConditionsSupported ? filters : [],
  };
}

/**
 * Resolves the model's rows against the options the client actually sent, so a
 * hallucinated label id drops the condition rather than creating a broken split.
 */
export function promptConditionsToFilters(
  conditions: z.infer<typeof promptToSplitSchema>["conditions"],
  options: SplitPromptOption[],
): MailSplitFilterDraft[] {
  const olderThanValues = new Set(OLDER_THAN_OPTIONS.map((o) => o.value));

  return conditions.flatMap((condition): MailSplitFilterDraft[] => {
    switch (condition.kind) {
      case "UNREAD":
        return [{ kind: MailSplitFilterKind.UNREAD, value: null }];
      case "STARRED":
        return [{ kind: MailSplitFilterKind.STARRED, value: null }];
      case "LABEL":
      case "CATEGORY": {
        const option = options.find((o) => o.id === condition.optionId);
        if (!option) return [];
        return [
          {
            kind:
              option.kind === "CATEGORY"
                ? MailSplitFilterKind.CATEGORY
                : MailSplitFilterKind.LABEL,
            value: option.value,
          },
        ];
      }
      case "SUBJECT": {
        const text = condition.text?.replace(/"/g, " ").trim() ?? "";
        if (!isValidSubjectFilter(text)) return [];
        return [{ kind: MailSplitFilterKind.SUBJECT, value: text }];
      }
      case "FROM":
      case "TO":
      case "CC": {
        const address = condition.address?.trim().toLowerCase();
        if (!address) return [];
        // Models sometimes drop the @ from a bare domain.
        const value = address.includes("@") ? address : `@${address}`;
        if (!senderFilterSchema.safeParse(value).success) return [];
        return [{ kind: MailSplitFilterKind[condition.kind], value }];
      }
      case "OLDER_THAN": {
        const age = condition.age?.trim() ?? "";
        if (!olderThanValues.has(age)) return [];
        return [{ kind: MailSplitFilterKind.OLDER_THAN, value: age }];
      }
    }
  });
}
