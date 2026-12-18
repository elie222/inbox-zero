import { atom } from "jotai";
import isEqual from "lodash/isEqual";
import type { ThreadSelection } from "@/app/(app)/[emailAccountId]/mail/types";
import type { SnoozeMode } from "@inboxzero/mail-core/commands";
import type {
  BlockCandidates,
  SenderFollowUp,
} from "@/app/(app)/[emailAccountId]/mail/sender-follow-up";

type SnoozePage = {
  page: "snooze";
  source: "snooze" | "readerSnooze";
  targets: ThreadSelection[];
};

type SnoozeAction = {
  targets: ThreadSelection[];
  /** A null time with mode `someday` parks the conversation with no date. */
  run: (until: Date | null, mode?: SnoozeMode) => void;
};

export const commandPalettePageAtom = atom<
  | { page: "root" | "accounts" | "follow-up" | "blocked" | "images" }
  | SnoozePage
  | null
>(null);
export const commandPaletteOpenAtom = atom(
  (get) => get(commandPalettePageAtom) !== null,
);

/**
 * Open state for the keyboard shortcuts dialog. Command K and the `?` shortcut
 * both write here so the dialog can live outside the mail screen.
 */
export const shortcutsDialogOpenAtom = atom(false);

/**
 * Open state for the feedback dialog, so both the sidebar and Command K can
 * open it. The mail screen has no global sidebar, so Command K is its only way in.
 */
export const feedbackDialogOpenAtom = atom(false);

/** Superhuman's Get Me To Zero dialog, opened from Command K. */
export const getMeToZeroOpenAtom = atom(false);

/** Superhuman's Bulk Actions list (recent runs, undo for 7 days), from Command K. */
export const bulkActionsOpenAtom = atom(false);

/** Open state for the Notifications dialog, opened from Command K. */
export const notificationsDialogOpenAtom = atom(false);

export type MailCommandContext = {
  actions: {
    archive: () => void;
    moveToInbox?: () => void;
    forward?: () => void;
    label?: () => void;
    addToSplit?: () => void;
    star?: () => void;
    markRead?: () => void;
    markSpam?: () => void;
    markUnread?: () => void;
    move?: () => void;
    mute?: () => void;
    unmute?: () => void;
    openExternal?: () => void;
    snooze?: SnoozeAction;
    readerSnooze?: SnoozeAction;
    translate?: () => void;
    createEvent?: () => void;
    toggleCalendar?: () => void;
    copyEmail?: () => void;
    comment?: () => void;
    /** Write with AI: a reply to the open conversation with the AI box open. */
    writeWithAi?: () => void;
    trash?: () => void;
    /** Move to Important / Move to Other for the targets, sender or domain. */
    moveToSplit?: (
      target: "important" | "other",
      scope: "thread" | "sender" | "domain",
    ) => void;
    print?: () => void;
    openLinksAndAttachments?: () => void;
    toggleAutoSummarize?: () => void;
  };
  /** With one target: whose mail a sender or domain move applies to. */
  moveSender?: { address: string; domain?: string };
  allStarred?: boolean;
  /** Senders of the targets, for Block sender and Block domain. */
  blockCandidates?: BlockCandidates | null;
  autoSummarize?: boolean;
  hasRead: boolean;
  hasUnread: boolean;
  openExternalLabel?: string;
  target?: { emailAccountId: string; threadId: string };
  targetCount: number;
};

export type SenderCommandContext = {
  /** False when the sender has no unsubscribe link and Cmd+U blocks instead. */
  canUnsubscribe: boolean;
  emailAccountId: string;
  isAutoArchived: boolean;
  isAutoArchiveDisabled: boolean;
  isUnsubscribeDisabled: boolean;
  unsubscribeLabel: string;
  threadId: string;
  toggleAutoArchive: () => void;
  unsubscribe: () => void;
};

/**
 * The active mail list owns its selection state and actions. This bridge lets
 * the app-wide palette consume them without duplicating that state.
 */
export const mailCommandContextAtom = atom<MailCommandContext | null>(null);

/** Sender actions are resolved inside the active target's account provider. */
export const senderCommandContextAtom = atom<SenderCommandContext | null>(null);

// A refresh may replace the action without changing which conversations it owns.
export function getActiveSnooze(
  page: SnoozePage,
  actions:
    | Pick<MailCommandContext["actions"], SnoozePage["source"]>
    | undefined,
) {
  const action = actions?.[page.source];
  return action && isEqual(page.targets, action.targets)
    ? action.run
    : undefined;
}

/**
 * The choice offered after Mark Spam (block the sender?) or Unsubscribe (Mark
 * Done all, Trash all, or keep). Command K shows it as soon as it is set.
 */
export const senderFollowUpAtom = atom<SenderFollowUp | null>(null);

/**
 * Sender-wide changes through the mail screen's engine, so they are optimistic
 * and undoable with Z. Unset away from the mail screen.
 */
export type SenderBulkActions = {
  markDoneAll: (sender: string, emailAccountId: string) => Promise<void>;
  trashAll: (sender: string, emailAccountId: string) => Promise<void>;
};
export const senderBulkActionsAtom = atom<SenderBulkActions | null>(null);

/** Commands the open mail screen offers that act on the view, not on mail. */
export type MailScreenCommands = {
  /** Present while a search is open in a single account. */
  newSplitFromSearch?: () => void;
};

export const mailScreenCommandsAtom = atom<MailScreenCommands | null>(null);
