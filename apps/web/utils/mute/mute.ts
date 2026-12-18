import prisma from "@/utils/prisma";
import type { EmailLabel, EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import type { ParsedMessage } from "@/utils/types";
import { internalDateToDate } from "@/utils/date";
import { mapWithConcurrency } from "@/utils/async";
import { MUTED_LABEL_NAME, isMutedLabel } from "@/utils/mute/label";

// Mute, as in Superhuman: the conversation is marked done now, and every
// later reply to it is filed away read instead of landing in the inbox. The
// MutedThread row is what incoming-mail processing looks up (one indexed read
// per incoming message); the provider label "Inbox Zero/Muted" mirrors it so the
// conversation shows as muted, and the Muted view lists it.
//
// Gmail's native mute (the MUTED system label) is not reachable through the
// Gmail API, so this cannot use it: a reply first lands in the inbox and is
// filed away when the push notification or the next mail sync reaches the
// server, usually within seconds. Gmail's and Outlook's own phone apps can
// notify for it in that window.

/** How long after muting a missing label is put down to the label still being applied. */
const LABEL_GRACE_MS = 60_000;
const LIST_MAX = 50;

export async function findMutedLabel(
  provider: EmailProvider,
): Promise<EmailLabel | null> {
  const label = await provider.getLabelByName(MUTED_LABEL_NAME);
  return label && isMutedLabel(label) ? label : null;
}

export async function getOrCreateMutedLabel(
  provider: EmailProvider,
): Promise<EmailLabel> {
  const existing = await findMutedLabel(provider);
  if (existing) return existing;
  try {
    return await provider.createLabel(MUTED_LABEL_NAME);
  } catch (error) {
    // Two mutes at once can both try to create it; the loser reads it back.
    const created = await findMutedLabel(provider);
    if (created) return created;
    throw error;
  }
}

/** Records conversations as muted, restarting the clock for ones already muted. */
export async function recordMutedThreads({
  emailAccountId,
  threadIds,
}: {
  emailAccountId: string;
  threadIds: string[];
}) {
  const ids = [...new Set(threadIds)];
  if (!ids.length) return;
  const mutedAt = new Date();
  await prisma.$transaction(
    ids.map((threadId) =>
      prisma.mutedThread.upsert({
        where: { emailAccountId_threadId: { emailAccountId, threadId } },
        create: { emailAccountId, threadId, mutedAt },
        update: { mutedAt },
      }),
    ),
  );
}

export async function clearMutedThreads({
  emailAccountId,
  threadIds,
}: {
  emailAccountId: string;
  threadIds: string[];
}) {
  const ids = [...new Set(threadIds)];
  if (!ids.length) return;
  await prisma.mutedThread.deleteMany({
    where: { emailAccountId, threadId: { in: ids } },
  });
}

/**
 * The Muted label is the mute, wherever it is added or taken off (the label
 * tools as well as mute and unmute), so the record that files later replies
 * away follows it.
 */
export async function followMutedLabelChange({
  emailAccountId,
  threadIds,
  added = [],
  removed = [],
}: {
  emailAccountId: string;
  threadIds: string[];
  added?: { name?: string | null }[];
  removed?: { name?: string | null }[];
}) {
  if (added.some(isMutedLabel))
    await recordMutedThreads({ emailAccountId, threadIds });
  else if (removed.some(isMutedLabel))
    await clearMutedThreads({ emailAccountId, threadIds });
}

/**
 * Mutes one conversation in the mailbox and records it: every message gets
 * the Muted label, the conversation is archived and marked read.
 */
export async function muteThread({
  emailAccountId,
  ownerEmail,
  provider,
  threadId,
  messages,
  label,
}: {
  emailAccountId: string;
  ownerEmail: string;
  provider: EmailProvider;
  threadId: string;
  messages: Pick<ParsedMessage, "id">[];
  label: EmailLabel;
}) {
  for (const message of messages) {
    await provider.labelMessage({
      messageId: message.id,
      labelId: label.id,
      labelName: label.name,
    });
  }
  await provider.archiveThread(threadId, ownerEmail);
  await provider.markReadThread(threadId, true);
  await recordMutedThreads({ emailAccountId, threadIds: [threadId] });
}

/**
 * Unmutes one conversation: the Muted label comes off and later replies reach
 * the inbox again. Like Superhuman, it does not move the conversation back.
 */
export async function unmuteThread({
  emailAccountId,
  provider,
  threadId,
  label,
}: {
  emailAccountId: string;
  provider: EmailProvider;
  threadId: string;
  label: EmailLabel | null;
}) {
  if (label) await provider.removeThreadLabel(threadId, label.id);
  await clearMutedThreads({ emailAccountId, threadIds: [threadId] });
}

/**
 * A list_muted page position. Muting a selection gives every conversation in
 * it the same mutedAt, so the row id breaks ties and no row is skipped.
 */
export function encodeMutedCursor(row: { mutedAt: Date; id: string }) {
  return Buffer.from(
    JSON.stringify([row.mutedAt.toISOString(), row.id]),
  ).toString("base64url");
}

export function decodeMutedCursor(
  cursor: string,
): { mutedAt: Date; id: string } | null {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [time, id] = value;
    if (typeof time !== "string" || typeof id !== "string" || !id) return null;
    const mutedAt = new Date(time);
    return Number.isNaN(mutedAt.getTime()) ? null : { mutedAt, id };
  } catch {
    return null;
  }
}

export async function listMutedThreads({
  emailAccountId,
  limit = LIST_MAX,
  cursor,
}: {
  emailAccountId: string;
  limit?: number;
  /** nextCursor from the previous page. */
  cursor?: string;
}) {
  const take = Math.min(Math.max(1, Math.trunc(limit)), LIST_MAX);
  const after = cursor ? decodeMutedCursor(cursor) : null;
  if (cursor && !after)
    throw new Error("cursor is not one a previous list_muted call returned.");
  const rows = await prisma.mutedThread.findMany({
    where: {
      emailAccountId,
      ...(after && {
        OR: [
          { mutedAt: { lt: after.mutedAt } },
          { mutedAt: after.mutedAt, id: { lt: after.id } },
        ],
      }),
    },
    orderBy: [{ mutedAt: "desc" }, { id: "desc" }],
    take: take + 1,
    select: { id: true, threadId: true, mutedAt: true },
  });
  const page = rows.slice(0, take);
  return {
    threads: page.map(({ threadId, mutedAt }) => ({ threadId, mutedAt })),
    nextCursor:
      rows.length > take ? encodeMutedCursor(page[page.length - 1]) : null,
  };
}

type MuteCandidate = Pick<
  ParsedMessage,
  "id" | "threadId" | "labelIds" | "internalDate"
>;

/**
 * Files away replies that arrived in muted conversations: archived, marked
 * read and labelled Muted. Returns the ids of the messages that belong to a
 * muted conversation, which the caller must not treat as new inbox mail.
 *
 * Only messages received after the mute count, so a muted conversation the
 * user moved back to the inbox by hand stays where they put it.
 */
export async function muteIncomingMessages(
  input: MuteIncomingInput,
): Promise<Set<string>> {
  return (await fileMutedReplies(input)).muted;
}

type MuteIncomingInput = {
  emailAccountId: string;
  provider: EmailProvider;
  messages: MuteCandidate[];
  logger: Logger;
  now?: Date;
};

/**
 * `muted`: replies in muted conversations. `filed`: the ones this call
 * changed in the mailbox.
 *
 * Each reply is filed once. The Muted label goes on last, so a reply that
 * carries it has been handled, and a later change to it (marked unread or
 * moved back to the inbox by the user, which Gmail's sync and Outlook's
 * "updated" notifications both report) is left alone.
 */
async function fileMutedReplies({
  emailAccountId,
  provider,
  messages,
  logger,
  now = new Date(),
}: MuteIncomingInput) {
  const muted = new Set<string>();
  const filed = new Set<string>();
  const candidates = messages.filter(
    (message) =>
      message.threadId &&
      !message.labelIds?.includes("SENT") &&
      !message.labelIds?.includes("DRAFT"),
  );
  if (!candidates.length) return { muted, filed };

  const rows = await prisma.mutedThread.findMany({
    where: {
      emailAccountId,
      threadId: { in: [...new Set(candidates.map((m) => m.threadId))] },
    },
    select: { threadId: true, mutedAt: true },
  });
  if (!rows.length) return { muted, filed };
  const mutedAtByThread = new Map(
    rows.map((row) => [row.threadId, row.mutedAt]),
  );

  const replies = candidates.filter((message) => {
    const mutedAt = mutedAtByThread.get(message.threadId);
    if (!mutedAt) return false;
    const receivedAt = internalDateToDate(message.internalDate, {
      fallbackToNow: false,
    });
    return (
      Number.isFinite(receivedAt.getTime()) &&
      receivedAt.getTime() > mutedAt.getTime()
    );
  });
  if (!replies.length) return { muted, filed };

  const label = await findMutedLabel(provider);
  // Outlook can report a category by name instead of id.
  const isFiled = (message: MuteCandidate) =>
    Boolean(
      label &&
        (message.labelIds?.includes(label.id) ||
          message.labelIds?.includes(label.name)),
    );
  const pending: MuteCandidate[] = [];
  for (const message of replies) {
    if (isFiled(message)) muted.add(message.id);
    else pending.push(message);
  }
  if (!pending.length) return { muted, filed };

  const stillMuted = await stillMutedThreads({
    emailAccountId,
    provider,
    label,
    replies: pending,
    mutedAtByThread,
    now,
    logger,
  });

  for (const message of pending) {
    if (!stillMuted.has(message.threadId)) continue;
    muted.add(message.id);
    const labelIds = message.labelIds ?? [];
    const inInbox = labelIds.includes("INBOX");
    const unread = labelIds.includes("UNREAD");
    try {
      if (inInbox) await provider.archiveMessages([message.id]);
      if (unread) await provider.markMessagesReadState([message.id], true);
      if (label) {
        await provider.labelMessage({
          messageId: message.id,
          labelId: label.id,
          labelName: label.name,
        });
      }
      if (inInbox || unread || label) filed.add(message.id);
      logger.info("Filed away a reply to a muted conversation", {
        threadId: message.threadId,
      });
    } catch (error) {
      // Without the label it is tried again on the next change.
      if (inInbox || unread) filed.add(message.id);
      logger.warn("Couldn't file away a reply to a muted conversation", {
        threadId: message.threadId,
        error,
      });
    }
  }
  return { muted, filed };
}

/**
 * A mute whose label was taken off in the mail app itself has ended there, so
 * its row goes too. Checked only for conversations that just got a reply.
 */
async function stillMutedThreads({
  emailAccountId,
  provider,
  label,
  replies,
  mutedAtByThread,
  now,
  logger,
}: {
  emailAccountId: string;
  provider: EmailProvider;
  label: EmailLabel | null;
  replies: MuteCandidate[];
  mutedAtByThread: Map<string, Date>;
  now: Date;
  logger: Logger;
}) {
  const threadIds = [...new Set(replies.map((message) => message.threadId))];
  const unmuted: string[] = [];
  const results = await mapWithConcurrency(threadIds, 3, async (threadId) => {
    const mutedAt = mutedAtByThread.get(threadId);
    if (mutedAt && now.getTime() - mutedAt.getTime() < LABEL_GRACE_MS)
      return threadId;
    if (!label) {
      unmuted.push(threadId);
      return null;
    }
    try {
      const thread = await provider.getThreadMessages(threadId);
      const replyIds = new Set(replies.map((message) => message.id));
      const labelled = thread.some(
        (message) =>
          !replyIds.has(message.id) &&
          (message.labelIds?.includes(label.id) ||
            message.labelIds?.includes(label.name)),
      );
      if (labelled) return threadId;
      unmuted.push(threadId);
      return null;
    } catch (error) {
      // Unknown either way: keep the user's mute.
      logger.warn("Couldn't check a muted conversation's label", { error });
      return threadId;
    }
  });
  if (unmuted.length) {
    await clearMutedThreads({ emailAccountId, threadIds: unmuted });
    logger.info("Muted label removed in the mail app; unmuted", {
      count: unmuted.length,
    });
  }
  return new Set(results.filter((id): id is string => id !== null));
}

/**
 * The mail sync's view of new mail: replies to muted conversations are filed
 * away before the page reaches the app, so they never show in the inbox or
 * raise a desktop notification, even when the push notification was missed.
 * Returns the messages as they now stand.
 */
export async function muteSyncedMessages({
  emailAccountId,
  provider,
  messages,
  logger,
}: {
  emailAccountId: string;
  provider: EmailProvider;
  messages: ParsedMessage[];
  logger: Logger;
}): Promise<ParsedMessage[]> {
  const fresh = messages.filter(
    (message) =>
      message.labelIds?.includes("INBOX") ||
      message.labelIds?.includes("UNREAD"),
  );
  if (!fresh.length) return messages;
  let filedIds: Set<string>;
  try {
    ({ filed: filedIds } = await fileMutedReplies({
      emailAccountId,
      provider,
      messages: fresh,
      logger,
    }));
  } catch (error) {
    // Sync must not stall on mute: the push notification files it away too.
    logger.warn("Couldn't check synced mail for muted conversations", {
      error,
    });
    return messages;
  }
  if (!filedIds.size) return messages;

  // Only replies filed just now are re-read; one the user changed after it
  // was filed passes through as they left it.
  const updated = new Map<string, ParsedMessage>();
  for (const message of messages) {
    if (!filedIds.has(message.id)) continue;
    const current = await provider
      .getMessage(message.id)
      .catch(() => filedAwayCopy(message, provider.name));
    updated.set(message.id, current);
  }
  return messages.map((message) => updated.get(message.id) ?? message);
}

/** The message as it reads once archived and read, for when it can't be re-read. */
export function filedAwayCopy(
  message: ParsedMessage,
  providerName: EmailProvider["name"],
): ParsedMessage {
  const labelIds = (message.labelIds ?? []).filter(
    (labelId) => labelId !== "INBOX" && labelId !== "UNREAD",
  );
  if (providerName === "microsoft" && !labelIds.includes("ARCHIVE"))
    labelIds.push("ARCHIVE");
  return { ...message, labelIds };
}
