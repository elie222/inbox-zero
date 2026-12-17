import { useEffect, useMemo } from "react";
import useSWR from "swr";
import { z } from "zod";
import type { MailSettingsResponse } from "@/app/api/mail/settings/route";
import {
  MailLayout,
  MailRemoteImages,
  MailSetupState,
  MailSplitFilterKind,
} from "@/generated/prisma/enums";

const mailSettingsSchema = z.object({
  layout: z.enum(MailLayout).nullable(),
  expandedPreview: z.boolean(),
  bundleInbox: z.boolean(),
  groupBySender: z.boolean(),
  autoSummarize: z.boolean(),
  instantReply: z.boolean(),
  defaultSplitId: z.string().nullable(),
  setup: z.enum(MailSetupState),
  remoteImages: z.enum(MailRemoteImages),
  splits: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      order: z.number(),
      matchAll: z.boolean(),
      bundleInInbox: z.boolean(),
      hideFromAll: z.boolean(),
      hideWhenEmpty: z.boolean(),
      notify: z.boolean(),
      filters: z.array(
        z.object({
          kind: z.enum(MailSplitFilterKind),
          value: z.string().nullable(),
        }),
      ),
    }),
  ),
}) satisfies z.ZodType<MailSettingsResponse>;

const MAIL_SETTINGS_URL = "/api/mail/settings";

export function mailSettingsKey(emailAccountId: string) {
  return [MAIL_SETTINGS_URL, emailAccountId] as const;
}

/**
 * One account's mail settings, fetched with that account's header (the
 * reader of another account in All Accounts gets its own settings). The key
 * is never restored from local storage, so the data always comes from the
 * network in this session.
 */
export function useAccountMailSettings(emailAccountId: string | null) {
  const swr = useSWR<MailSettingsResponse>(
    emailAccountId ? mailSettingsKey(emailAccountId) : null,
  );
  const data = useMemo(
    () =>
      mailSettingsSchema.safeParse(swr.data).success ? swr.data : undefined,
    [swr.data],
  );
  return { ...swr, data };
}

export function useMailSettings() {
  const swr = useSWR<MailSettingsResponse>(MAIL_SETTINGS_URL);
  // Persisted responses can predate the current settings format. Wait for
  // revalidation rather than exposing incompatible settings to consumers.
  const data = useMemo(
    () =>
      mailSettingsSchema.safeParse(swr.data).success ? swr.data : undefined,
    [swr.data],
  );

  const { mutate } = swr;
  const hasIncompatibleData = swr.data !== undefined && data === undefined;
  useEffect(() => {
    if (!hasIncompatibleData) return;
    // Hydration mutates SWR and can discard an in-flight request. Clear the
    // incompatible entry and explicitly start a fresh request.
    mutate(undefined, { revalidate: true, throwOnError: false });
  }, [hasIncompatibleData, mutate]);

  return { ...swr, data };
}
