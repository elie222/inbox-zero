import { z } from "zod";
import { senderFilterSchema } from "@/utils/split-inbox/sender-filter";
import { MailSplitFilterKind } from "@/generated/prisma/enums";
import { OLDER_THAN_OPTIONS } from "@/utils/split-inbox/split-query";

/** UNREAD and STARRED are whole conditions on their own; the rest name a target. */
const KINDS_REQUIRING_VALUE = new Set<MailSplitFilterKind>([
  MailSplitFilterKind.LABEL,
  MailSplitFilterKind.CATEGORY,
  MailSplitFilterKind.FROM,
  MailSplitFilterKind.TO,
  MailSplitFilterKind.CC,
  MailSplitFilterKind.SUBJECT,
  MailSplitFilterKind.OLDER_THAN,
]);

/** Subject text is matched as a phrase, so quotes would only end it early. */
export const MAX_SUBJECT_FILTER_LENGTH = 200;

const OLDER_THAN_VALUES = OLDER_THAN_OPTIONS.map((option) => option.value);

export const mailSplitFilterSchema = z
  .object({
    kind: z.nativeEnum(MailSplitFilterKind),
    value: z.string().trim().min(1).max(320).nullish(),
  })
  .refine(
    (filter) =>
      KINDS_REQUIRING_VALUE.has(filter.kind)
        ? !!filter.value
        : filter.value == null,
    {
      message: "Provide a value only for conditions that require one",
      path: ["value"],
    },
  )
  .refine(
    (filter) =>
      filter.kind !== MailSplitFilterKind.FROM ||
      senderFilterSchema.safeParse(filter.value).success,
    { message: "Enter a sender email address or @domain.com", path: ["value"] },
  )
  .refine(
    (filter) =>
      filter.kind !== MailSplitFilterKind.TO ||
      senderFilterSchema.safeParse(filter.value).success,
    {
      message: "Enter a recipient email address or @domain.com",
      path: ["value"],
    },
  )
  .refine(
    (filter) =>
      filter.kind !== MailSplitFilterKind.CC ||
      senderFilterSchema.safeParse(filter.value).success,
    {
      message: "Enter a Cc email address or @domain.com",
      path: ["value"],
    },
  )
  .refine(
    (filter) =>
      filter.kind !== MailSplitFilterKind.SUBJECT ||
      isValidSubjectFilter(filter.value),
    {
      message: `Enter subject text without quotes, at most ${MAX_SUBJECT_FILTER_LENGTH} characters`,
      path: ["value"],
    },
  )
  .refine(
    (filter) =>
      filter.kind !== MailSplitFilterKind.OLDER_THAN ||
      OLDER_THAN_VALUES.includes(filter.value ?? ""),
    { message: "Unknown age", path: ["value"] },
  );

export function isValidSubjectFilter(value: string | null | undefined) {
  return (
    !!value &&
    value.length <= MAX_SUBJECT_FILTER_LENGTH &&
    !value.includes('"') &&
    // Control characters would break the provider query the value is put in.
    !/\p{Cc}/u.test(value)
  );
}

export type MailSplitFilterDraft = z.infer<typeof mailSplitFilterSchema>;

/** One condition row per filter, so the cap matches what the builder can show. */
export const MAX_SPLIT_FILTERS = 25;

export const mailSplitFiltersSchema = z
  .array(mailSplitFilterSchema)
  .max(MAX_SPLIT_FILTERS);

export const mailSplitNameSchema = z.string().trim().min(1).max(60);
