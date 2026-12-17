import type { EmailProvider } from "@/utils/email/types";
import { GmailLabel } from "@/utils/gmail/label";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import type { ParsedMessage } from "@/utils/types";

/**
 * Where one conversation was moved: true for Important, false for Other,
 * null for no override (the provider's own sorting decides).
 */
export type ThreadSplitOverride = {
  threadId: string;
  important: boolean | null;
};

/**
 * Records Move to Important / Move to Other for conversations, so mail that
 * arrives in them later is sorted the same way. Returns what each one had
 * before, which undo writes back.
 */
export async function setThreadSplitOverrides({
  emailAccountId,
  overrides,
}: {
  emailAccountId: string;
  overrides: ThreadSplitOverride[];
}): Promise<ThreadSplitOverride[]> {
  const latest = new Map(
    overrides.map((override) => [override.threadId, override.important]),
  );
  const threadIds = [...latest.keys()];
  if (!threadIds.length) return [];

  const existing = await prisma.splitThreadOverride.findMany({
    where: { emailAccountId, threadId: { in: threadIds } },
    select: { threadId: true, important: true },
  });
  const before = new Map(
    existing.map((override) => [override.threadId, override.important]),
  );

  const cleared = threadIds.filter((threadId) => latest.get(threadId) === null);
  await prisma.$transaction([
    ...(cleared.length
      ? [
          prisma.splitThreadOverride.deleteMany({
            where: { emailAccountId, threadId: { in: cleared } },
          }),
        ]
      : []),
    ...threadIds.flatMap((threadId) => {
      const important = latest.get(threadId);
      if (important === null || important === undefined) return [];
      return [
        prisma.splitThreadOverride.upsert({
          where: { emailAccountId_threadId: { emailAccountId, threadId } },
          create: { emailAccountId, threadId, important },
          update: { important },
        }),
      ];
    }),
  ]);

  return threadIds.map((threadId) => ({
    threadId,
    important: before.get(threadId) ?? null,
  }));
}

/** Whether any conversation of the account was moved to Important or Other. */
export async function hasThreadSplitOverrides(
  emailAccountId: string,
): Promise<boolean> {
  const override = await prisma.splitThreadOverride.findFirst({
    where: { emailAccountId },
    select: { threadId: true },
  });
  return Boolean(override);
}

/** Whether the mailbox has this message in Important (Gmail) or Focused. */
export function isMessageImportant(
  message: Pick<ParsedMessage, "labelIds" | "inboxSection">,
): boolean {
  if (message.inboxSection) return message.inboxSection === "focused";
  return (message.labelIds ?? []).includes(GmailLabel.IMPORTANT);
}

/**
 * New mail in a conversation the user moved is sorted where they put it.
 * Gmail's importance classifier and Outlook's Focused inbox rate each new
 * message on its own, and one rated the other way would otherwise take the
 * whole conversation back to the split it was moved out of. Only a message
 * sorted the wrong way is changed, so the change it causes in the mailbox
 * doesn't come back here as another change to make.
 */
export async function applyThreadSplitOverride({
  emailAccountId,
  provider,
  message,
  logger,
}: {
  emailAccountId: string;
  provider: Pick<EmailProvider, "setMessagesImportance">;
  message: Pick<ParsedMessage, "id" | "threadId" | "labelIds" | "inboxSection">;
  logger: Logger;
}): Promise<boolean> {
  if (!message.threadId || !message.id) return false;
  const override = await prisma.splitThreadOverride.findUnique({
    where: {
      emailAccountId_threadId: { emailAccountId, threadId: message.threadId },
    },
    select: { important: true },
  });
  if (!override) return false;
  if (isMessageImportant(message) === override.important) return false;
  await provider.setMessagesImportance([message.id], override.important);
  logger.info("Kept a moved conversation in its split", {
    important: override.important,
  });
  return true;
}
