import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { MailNotificationMode } from "@/generated/prisma/enums";
import { SafeError } from "@/utils/error";
import prisma from "@/utils/prisma";
import { MAX_MAIL_SPLITS } from "@/utils/split-inbox/split-constants";

export const updateNotificationSettingsBody = z
  .object({
    mode: z.enum(MailNotificationMode),
    /**
     * Splits that notify in SPLITS mode. Left out keeps the current choice;
     * given, it replaces it.
     */
    splitIds: z
      .array(z.string().trim().min(1).max(128))
      .max(MAX_MAIL_SPLITS)
      .optional(),
  })
  .refine(
    (input) =>
      !input.splitIds || new Set(input.splitIds).size === input.splitIds.length,
    { message: "Split IDs must be unique", path: ["splitIds"] },
  );
export type UpdateNotificationSettingsBody = z.infer<
  typeof updateNotificationSettingsBody
>;

export type NotificationSettings = {
  /**
   * Null until the user picks a mode. Until then the phone notifies for High
   * priority mail and the desktop app for all new mail, as before modes.
   */
  mode: MailNotificationMode | null;
  /** Every split that can notify, with whether it does. All is left out. */
  splits: { id: string; name: string; notify: boolean }[];
};

export async function getNotificationSettings({
  emailAccountId,
}: {
  emailAccountId: string;
}): Promise<NotificationSettings> {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      mailNotificationMode: true,
      mailSplits: {
        // A split with no conditions is All, which is what ALL mode is.
        where: { filters: { some: {} } },
        orderBy: [{ order: "asc" }, { createdAt: "asc" }],
        select: { id: true, name: true, notify: true },
      },
    },
  });
  if (!emailAccount) throw new SafeError("Email account not found");
  return {
    mode: emailAccount.mailNotificationMode,
    splits: emailAccount.mailSplits,
  };
}

export async function updateNotificationSettings({
  emailAccountId,
  mode,
  splitIds,
}: UpdateNotificationSettingsBody & {
  emailAccountId: string;
}): Promise<NotificationSettings> {
  if (splitIds) {
    const owned = await prisma.mailSplit.findMany({
      where: {
        id: { in: splitIds },
        emailAccountId,
        filters: { some: {} },
      },
      select: { id: true },
    });
    if (owned.length !== splitIds.length)
      throw new SafeError("Split not found or cannot notify");
  }

  if (mode === MailNotificationMode.SPLITS) {
    const chosen =
      splitIds ??
      (
        await prisma.mailSplit.findMany({
          where: { emailAccountId, notify: true, filters: { some: {} } },
          select: { id: true },
        })
      ).map((split) => split.id);
    if (!chosen.length)
      throw new SafeError("Choose at least one split to be notified about");
  }

  await prisma.$transaction([
    prisma.emailAccount.update({
      where: { id: emailAccountId },
      data: { mailNotificationMode: mode },
    }),
    ...(splitIds
      ? [
          prisma.mailSplit.updateMany({
            where: { emailAccountId, id: { notIn: splitIds }, notify: true },
            data: { notify: false },
          }),
          prisma.mailSplit.updateMany({
            where: { emailAccountId, id: { in: splitIds } },
            data: { notify: true },
          }),
        ]
      : []),
  ]);

  return getNotificationSettings({ emailAccountId });
}

/** The mode and the splits that notify, as the new-mail paths need them. */
export async function getNotificationDecisionSettings(emailAccountId: string) {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      mailNotificationMode: true,
      mailSplits: {
        where: { notify: true, filters: { some: {} } },
        select: {
          matchAll: true,
          filters: {
            orderBy: { order: "asc" },
            select: { kind: true, value: true },
          },
        },
      },
    },
  });
  return {
    /** Null until the user picks a mode; see effectiveNotificationMode. */
    mode: emailAccount?.mailNotificationMode ?? null,
    notifySplits: emailAccount?.mailSplits ?? [],
  };
}

/**
 * Split mode with no split left to notify about would silence every new-mail
 * notification. Batched into the same transaction as a change that can remove
 * the last one (a split deleted or emptied, a label split removed), this moves
 * the account back to High priority. Its count is 1 when it did.
 */
export function fallBackWhenNoNotifySplits(
  emailAccountId: string,
  client: Pick<Prisma.TransactionClient, "emailAccount"> = prisma,
) {
  return client.emailAccount.updateMany({
    where: {
      id: emailAccountId,
      mailNotificationMode: MailNotificationMode.SPLITS,
      mailSplits: { none: { notify: true, filters: { some: {} } } },
    },
    data: { mailNotificationMode: MailNotificationMode.HIGH_PRIORITY },
  });
}
