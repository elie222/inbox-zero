import { atom } from "jotai";
import isEqual from "lodash/isEqual";
import type { ThreadSelection } from "@/app/(app)/[emailAccountId]/mail/types";

type SnoozePage = {
  page: "snooze";
  source: "snooze" | "readerSnooze";
  targets: ThreadSelection[];
};

type SnoozeAction = {
  targets: ThreadSelection[];
  run: (until: Date) => void;
};

export const commandPalettePageAtom = atom<
  { page: "root" | "accounts" } | SnoozePage | null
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
    openExternal?: () => void;
    snooze?: SnoozeAction;
    readerSnooze?: SnoozeAction;
    translate?: () => void;
    copyEmail?: () => void;
    comment?: () => void;
    trash?: () => void;
  };
  allStarred?: boolean;
  hasRead: boolean;
  hasUnread: boolean;
  openExternalLabel?: string;
  target?: { emailAccountId: string; threadId: string };
  targetCount: number;
};

export type SenderCommandContext = {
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
