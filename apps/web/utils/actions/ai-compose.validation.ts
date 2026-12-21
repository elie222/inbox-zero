import { z } from "zod";
import {
  WRITE_WITH_AI_MAX_DRAFT_LENGTH,
  WRITE_WITH_AI_MAX_INSTRUCTION_LENGTH,
} from "@/utils/ai/compose/write-with-ai.constants";

export const writeWithAiBody = z.object({
  instruction: z
    .string()
    .trim()
    .min(1)
    .max(WRITE_WITH_AI_MAX_INSTRUCTION_LENGTH),
  draftText: z.string().max(WRITE_WITH_AI_MAX_DRAFT_LENGTH).optional(),
  selectedText: z.string().max(WRITE_WITH_AI_MAX_DRAFT_LENGTH).optional(),
  /** The conversation a reply answers, for its context. */
  threadId: z.string().trim().min(1).optional(),
});
export type WriteWithAiBody = z.infer<typeof writeWithAiBody>;

export const getReplySuggestionsBody = z.object({
  threadId: z.string().trim().min(1),
});
export type GetReplySuggestionsBody = z.infer<typeof getReplySuggestionsBody>;
