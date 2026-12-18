import {
  ActionType,
  ExecutedRuleStatus,
  MailNotificationMode,
  type MailSplitFilterKind,
  SystemType,
} from "@/generated/prisma/enums";
import { createSplitMatcher } from "@/utils/split-inbox/thread-matches-split";
import type { ParsedMessage } from "@/utils/types";

/** What a notification is about; the mobile app reads it from `data.type`. */
export type NewMailNotificationKind = "to_reply" | "new_mail";

export type NotifySplit = {
  matchAll: boolean;
  filters: { kind: MailSplitFilterKind; value: string | null }[];
};

/** The parts of a rule run that tell whether the assistant flagged the mail. */
export type RuleOutcome = {
  existing?: boolean;
  status: ExecutedRuleStatus;
  rule?: { systemType?: SystemType | null } | null;
  actionItems?: {
    type: ActionType;
    label?: string | null;
    labelId?: string | null;
  }[];
};

const IMPORTANT = "IMPORTANT";

/**
 * Superhuman's "High priority": mail the assistant sorted into To Reply, or a
 * rule that marked it important (Gmail's Important label).
 */
export function isHighPriorityOutcome(results: readonly RuleOutcome[]) {
  return results.some((result) => {
    if (result.existing || result.status === ExecutedRuleStatus.SKIPPED)
      return false;
    if (result.rule?.systemType === SystemType.TO_REPLY) return true;
    return (result.actionItems ?? []).some(
      (action) =>
        action.type === ActionType.LABEL &&
        (action.labelId === IMPORTANT ||
          action.label?.trim().toUpperCase() === IMPORTANT),
    );
  });
}

function isTrashOrSpam(message: Pick<ParsedMessage, "labelIds">) {
  const labels = message.labelIds ?? [];
  return labels.includes("SPAM") || labels.includes("TRASH");
}

/** Gmail's INBOX label; Outlook messages in the Inbox folder carry it too. */
function isInInbox(message: Pick<ParsedMessage, "labelIds">) {
  return (message.labelIds ?? []).includes("INBOX");
}

/** Where a notification shows. Each keeps its old behaviour until a mode is picked. */
export type NotificationChannel = "push" | "desktop";

/**
 * The mode a channel follows. An account that never picked one (null) keeps
 * what each channel did before modes existed: the phone alerts for To Reply
 * mail and the desktop app shows all new mail.
 */
export function effectiveNotificationMode(
  mode: MailNotificationMode | null | undefined,
  channel: NotificationChannel,
): MailNotificationMode {
  if (mode) return mode;
  return channel === "desktop"
    ? MailNotificationMode.ALL
    : MailNotificationMode.HIGH_PRIORITY;
}

/**
 * Whether the phone's mode notifies about mail no rule has looked at (All,
 * Split), so the mailbox stays watched without rules or AI access.
 */
export function pushNotifiesWithoutRules(
  mode: MailNotificationMode | null | undefined,
) {
  const effective = effectiveNotificationMode(mode, "push");
  return (
    effective === MailNotificationMode.ALL ||
    effective === MailNotificationMode.SPLITS
  );
}

/** Whether a mode depends on where the rules left the message. */
export function decidesOnCurrentMessage(mode: MailNotificationMode) {
  return (
    mode === MailNotificationMode.ALL || mode === MailNotificationMode.SPLITS
  );
}

/**
 * Decides whether one new message notifies under the account's mode. Returns
 * the kind of notification, or null for none. High priority keeps its own
 * kind so apps that already handle To Reply alerts keep working.
 */
export function decideNewMailNotification({
  mode,
  notifySplits,
  message,
  results,
  now = new Date(),
}: {
  mode: MailNotificationMode;
  notifySplits: readonly NotifySplit[];
  message: Pick<
    ParsedMessage,
    "labelIds" | "headers" | "internalDate" | "inboxSection"
  >;
  results: readonly RuleOutcome[];
  now?: Date;
}): NewMailNotificationKind | null {
  switch (mode) {
    case MailNotificationMode.OFF:
      return null;
    case MailNotificationMode.HIGH_PRIORITY:
      return isHighPriorityOutcome(results) ? "to_reply" : null;
    case MailNotificationMode.ALL:
      // Every new email in the inbox: mail a rule or filter moved out of it
      // (archived newsletters, receipts, cold email) does not notify.
      if (!isInInbox(message) || isTrashOrSpam(message)) return null;
      return isHighPriorityOutcome(results) ? "to_reply" : "new_mail";
    case MailNotificationMode.SPLITS: {
      // Splits divide the inbox. A split matched only by Outlook's Focused or
      // Other carries no inbox condition, so mail a rule archived, or mail in
      // Junk or Deleted Items, is left out here as in All.
      if (!isInInbox(message) || isTrashOrSpam(message)) return null;
      const thread = { messages: [message] };
      const matches = notifySplits.some(
        (split) =>
          split.filters.length > 0 && createSplitMatcher(split, now)(thread),
      );
      if (!matches) return null;
      return isHighPriorityOutcome(results) ? "to_reply" : "new_mail";
    }
  }
}
