import { z } from "zod";
import { MAX_MAIL_SPLITS } from "@/utils/split-inbox/split-constants";
import {
  MailLayout,
  MailRemoteImages,
  MailSetupState,
} from "@/generated/prisma/enums";
import {
  mailSplitFiltersSchema,
  mailSplitNameSchema,
} from "@/utils/split-inbox/split-filters";

const CONJUNCTION_MESSAGE =
  "Use match any for multiple senders, recipients, subjects or inbox sections";

export const createMailSplitBody = z
  .object({
    name: mailSplitNameSchema,
    filters: mailSplitFiltersSchema,
    /** False shows mail matching any one condition instead of all of them. */
    matchAll: z.boolean().default(true),
    /** Leaves the tab off the strip while nothing is in it. */
    hideWhenEmpty: z.boolean().default(false),
  })
  .refine(validConjunction, {
    message: CONJUNCTION_MESSAGE,
    path: ["filters"],
  });
export type CreateMailSplitBody = z.infer<typeof createMailSplitBody>;

export const updateMailSplitBody = z
  .object({
    id: z.string(),
    name: mailSplitNameSchema,
    filters: mailSplitFiltersSchema,
    matchAll: z.boolean().default(true),
    /** Left out keeps the split's current setting. */
    hideWhenEmpty: z.boolean().optional(),
  })
  .refine(validConjunction, {
    message: CONJUNCTION_MESSAGE,
    path: ["filters"],
  });
export type UpdateMailSplitBody = z.infer<typeof updateMailSplitBody>;

// The client sends the account's available labels and categories so the server
// doesn't have to re-fetch them from the provider; the AI only ever picks from
// these, so it can't invent a label that doesn't exist.
const splitPromptOption = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1),
  kind: z.enum(["LABEL", "CATEGORY"]),
  value: z.string().trim().min(1),
});
export type SplitPromptOptionInput = z.infer<typeof splitPromptOption>;

export const buildMailSplitFromPromptBody = z.object({
  prompt: z.string().trim().min(1).max(300),
  options: z.array(splitPromptOption).max(500),
  senders: z.array(z.string().trim().max(320).pipe(z.email())).max(200),
});
export type BuildMailSplitFromPromptBody = z.infer<
  typeof buildMailSplitFromPromptBody
>;

export const reorderMailSplitsBody = z.object({
  ids: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_MAIL_SPLITS)
    .refine(
      (ids) => new Set(ids).size === ids.length,
      "Split IDs must be unique",
    ),
});

export const addSendersToMailSplitBody = z.object({
  id: z.string(),
  senders: z
    .array(z.string().trim().max(320).pipe(z.email()))
    .min(1)
    // The split's condition cap is enforced after senders it already covers
    // are dropped, so this only bounds the request.
    .max(500),
});

export const deleteMailSplitBody = z.object({ id: z.string() });
export type DeleteMailSplitBody = z.infer<typeof deleteMailSplitBody>;

export const setMailSplitBundleBody = z.object({
  id: z.string(),
  bundleInInbox: z.boolean(),
});

export const setMailSplitHideFromAllBody = z.object({
  id: z.string(),
  hideFromAll: z.boolean(),
});

export const updateMailPreferencesBody = z
  .object({
    layout: z.nativeEnum(MailLayout).optional(),
    expandedPreview: z.boolean().optional(),
    bundleInbox: z.boolean().optional(),
    groupBySender: z.boolean().optional(),
    autoSummarize: z.boolean().optional(),
    instantReply: z.boolean().optional(),
    /** Null goes back to opening on the first tab. */
    defaultSplitId: z.string().min(1).nullable().optional(),
    setup: z.enum(MailSetupState).optional(),
    /** Superhuman's Image Settings: always load, ask, or never load. */
    remoteImages: z.enum(MailRemoteImages).optional(),
  })
  // Every field is optional so a caller can update one preference without
  // restating the others, which would otherwise also accept an empty update.
  .refine((data) => Object.values(data).some((value) => value !== undefined), {
    message: "Provide at least one preference",
  });
export type UpdateMailPreferencesBody = z.infer<
  typeof updateMailPreferencesBody
>;

function validConjunction(split: {
  matchAll: boolean;
  filters: { kind: string; value?: string | null }[];
}) {
  if (!split.matchAll) return true;
  const addressCount = (kind: string) =>
    new Set(
      split.filters
        .filter((filter) => filter.kind === kind)
        .map((filter) => filter.value),
    ).size;
  const sections = new Set(
    split.filters
      .filter(
        (filter) =>
          filter.kind === "CATEGORY" &&
          (filter.value === "focused" || filter.value === "other"),
      )
      .map((filter) => filter.value),
  );
  // The provider query holds one value per field, so a second sender,
  // recipient or subject under "match all" could only match nothing.
  return (
    addressCount("FROM") <= 1 &&
    addressCount("TO") <= 1 &&
    addressCount("CC") <= 1 &&
    addressCount("SUBJECT") <= 1 &&
    sections.size <= 1
  );
}
