import { z } from "zod";
import { extractEmailAddress, splitRecipientList } from "@/utils/email";
import {
  isValidSnippetShortcut,
  normalizeSnippetShortcut,
} from "@/utils/snippets/snippet-shortcut";

const snippetShortcutSchema = z
  .string()
  .trim()
  .transform(normalizeSnippetShortcut)
  .refine(isValidSnippetShortcut, {
    message:
      "Start with a letter. Use lowercase letters, numbers, and hyphens.",
  });

// A comma-separated recipient list, as in the composer's fields. Empty clears
// the default; leaving the field out keeps it.
const snippetRecipientsSchema = z
  .string()
  .trim()
  .max(2000)
  .refine(
    (value) =>
      splitRecipientList(value).every((recipient) =>
        Boolean(extractEmailAddress(recipient)),
      ),
    { message: "Use email addresses separated by commas." },
  )
  .nullish();

export const snippetDefaultsFields = {
  subject: z.string().trim().max(998).nullish(),
  to: snippetRecipientsSchema,
  cc: snippetRecipientsSchema,
  bcc: snippetRecipientsSchema,
};

export const createSnippetBody = z.object({
  content: z.string().trim().min(1, "Content is required").max(10_000),
  shortcut: snippetShortcutSchema,
  ...snippetDefaultsFields,
});
export type CreateSnippetBody = z.infer<typeof createSnippetBody>;

export const updateSnippetBody = z.object({
  content: z.string().trim().min(1, "Content is required").max(10_000),
  id: z.string().min(1),
  shortcut: snippetShortcutSchema,
  ...snippetDefaultsFields,
});
export type UpdateSnippetBody = z.infer<typeof updateSnippetBody>;

export const deleteSnippetBody = z.object({
  id: z.string().min(1),
});
export type DeleteSnippetBody = z.infer<typeof deleteSnippetBody>;
