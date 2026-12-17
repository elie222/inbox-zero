import { z } from "zod";
import { MailNotificationMode } from "@/generated/prisma/enums";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import {
  decideNewMailNotification,
  effectiveNotificationMode,
  isHighPriorityOutcome,
  type RuleOutcome,
} from "@/utils/notifications/new-mail-notification";
import { getNotificationDecisionSettings } from "@/utils/notifications/notification-settings";
import prisma from "@/utils/prisma";
import { mapWithConcurrency } from "@/utils/async";

export const MAX_DECIDED_MESSAGES = 50;
/** Split mode reads each message from the provider, so it is bounded more. */
export const MAX_FETCHED_MESSAGES = 20;
const FETCH_CONCURRENCY = 5;

export const decideNotificationsBody = z.object({
  messageIds: z
    .array(z.string().trim().min(1).max(256))
    .min(1)
    .max(MAX_DECIDED_MESSAGES),
});

export type NotificationDecision = {
  mode: MailNotificationMode;
  /** Messages to show a notification for now. */
  notify: string[];
  /**
   * High priority only: the assistant has not looked at these yet. Asking again
   * once it has (seconds later) gives a final answer.
   */
  pending: string[];
  /**
   * Split only: ids past the ones read in this request. The desktop app asks
   * again about these straight away.
   */
  undecided: string[];
};

/**
 * Which of a batch of newly synced messages the desktop app notifies about,
 * by the account's notification mode. The desktop app sees new mail before the
 * server's rules have run, so High priority can answer "pending".
 */
export async function decideDesktopNotifications({
  emailAccountId,
  messageIds,
  provider,
  logger,
  now = new Date(),
}: {
  emailAccountId: string;
  messageIds: string[];
  provider: Pick<EmailProvider, "getMessage">;
  logger: Logger;
  now?: Date;
}): Promise<NotificationDecision> {
  const ids = [...new Set(messageIds)];
  const settings = await getNotificationDecisionSettings(emailAccountId);
  // An account that never picked a mode keeps the desktop app's old
  // behaviour, which showed all new mail.
  const mode = effectiveNotificationMode(settings.mode, "desktop");
  const { notifySplits } = settings;

  if (mode === MailNotificationMode.OFF)
    return { mode, notify: [], pending: [], undecided: [] };
  if (mode === MailNotificationMode.ALL)
    return { mode, notify: ids, pending: [], undecided: [] };

  const outcomes = await ruleOutcomesByMessage(emailAccountId, ids);

  if (mode === MailNotificationMode.HIGH_PRIORITY) {
    const unprocessed = ids.filter((id) => !outcomes.has(id));
    const waitsForRules =
      unprocessed.length > 0 &&
      (await prisma.rule.count({ where: { emailAccountId, enabled: true } })) >
        0;
    return {
      mode,
      notify: ids.filter((id) => isHighPriorityOutcome(outcomes.get(id) ?? [])),
      pending: waitsForRules ? unprocessed : [],
      undecided: [],
    };
  }

  const notify: string[] = [];
  const read = ids.slice(0, MAX_FETCHED_MESSAGES);
  await mapWithConcurrency(read, FETCH_CONCURRENCY, async (id) => {
    try {
      const message = await provider.getMessage(id);
      const kind = decideNewMailNotification({
        mode,
        notifySplits,
        message,
        results: outcomes.get(id) ?? [],
        now,
      });
      if (kind) notify.push(id);
    } catch (error) {
      logger.warn("Could not read message for a notification decision", {
        error,
      });
    }
  });
  return {
    mode,
    notify: ids.filter((id) => notify.includes(id)),
    pending: [],
    undecided: ids.slice(read.length),
  };
}

async function ruleOutcomesByMessage(emailAccountId: string, ids: string[]) {
  const rows = await prisma.executedRule.findMany({
    where: { emailAccountId, messageId: { in: ids } },
    select: {
      messageId: true,
      status: true,
      rule: { select: { systemType: true } },
      actionItems: { select: { type: true, label: true, labelId: true } },
    },
  });
  const outcomes = new Map<string, RuleOutcome[]>();
  for (const row of rows) {
    const list = outcomes.get(row.messageId) ?? [];
    list.push(row);
    outcomes.set(row.messageId, list);
  }
  return outcomes;
}
