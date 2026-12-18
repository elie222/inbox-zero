import type { I18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  BellIcon,
  BellOffIcon,
  CalendarDaysIcon,
  CalendarPlusIcon,
  Clock3Icon,
  CopyIcon,
  ExternalLinkIcon,
  FolderInputIcon,
  ForwardIcon,
  LinkIcon,
  MailXIcon,
  MailIcon,
  MailOpenIcon,
  LanguagesIcon,
  ShieldAlertIcon,
  TagIcon,
  StarIcon,
  Trash2Icon,
  MessageSquareIcon,
  PrinterIcon,
  SparklesIcon,
  SplitIcon,
} from "lucide-react";
import type { Command } from "@/lib/commands/types";
import { getShortcutHint } from "@/lib/shortcuts/registry";

type MailCommandActions = {
  archive: () => void;
  /** Replaces archive when every target is already archived. */
  moveToInbox?: () => void;
  forward?: () => void;
  label?: () => void;
  addToSplit?: () => void;
  star?: () => void;
  markRead?: () => void;
  markSpam?: () => void;
  markUnread?: () => void;
  move?: () => void;
  /** Superhuman's Mute: done now, later replies skip the inbox. */
  mute?: () => void;
  /** Offered instead of mute when every target is muted. */
  unmute?: () => void;
  openSnooze?: () => void;
  openExternal?: () => void;
  translate?: () => void;
  createEvent?: () => void;
  toggleCalendar?: () => void;
  copyEmail?: () => void;
  comment?: () => void;
  writeWithAi?: () => void;
  trash?: () => void;
  toggleAutoArchive?: () => void;
  unsubscribe?: () => void;
  print?: () => void;
  openLinksAndAttachments?: () => void;
  toggleAutoSummarize?: () => void;
};

export function buildMailCommandPalette({
  actions,
  allStarred = false,
  autoSummarize = true,
  hasRead,
  hasUnread,
  isAutoArchived = false,
  isAutoArchiveDisabled = false,
  isUnsubscribeDisabled = false,
  unsubscribeLabel,
  openExternalLabel,
  targetCount,
  i18n,
}: {
  actions: MailCommandActions;
  allStarred?: boolean;
  /** Whether Auto Summarize is on, so the palette offers to turn it off. */
  autoSummarize?: boolean;
  hasRead: boolean;
  hasUnread: boolean;
  isAutoArchived?: boolean;
  isAutoArchiveDisabled?: boolean;
  isUnsubscribeDisabled?: boolean;
  unsubscribeLabel?: string;
  openExternalLabel?: string;
  targetCount: number;
  i18n: I18n;
}): Command[] {
  if (targetCount === 0) return [];

  const commands: Command[] = [
    actions.moveToInbox
      ? {
          id: "mail-move-to-inbox",
          label: t(i18n)`${plural(targetCount, {
            one: "Mark not done",
            other: "Mark # conversations not done",
          })}`,
          icon: ArchiveRestoreIcon,
          shortcut: getShortcutHint("markNotDone"),
          section: "actions",
          priority: 0,
          keywords: ["not done", "unarchive", "restore", "inbox"],
          action: actions.moveToInbox,
        }
      : {
          id: "mail-archive",
          label: t(i18n)`${plural(targetCount, {
            one: "Mark done",
            other: "Mark # conversations done",
          })}`,
          icon: ArchiveIcon,
          shortcut: getShortcutHint("archive"),
          section: "actions",
          priority: 0,
          keywords: ["done", "archive", "remove", "inbox"],
          action: actions.archive,
        },
  ];

  if (targetCount === 1 && actions.forward) {
    commands.push({
      id: "mail-forward",
      label: t(i18n)`Forward`,
      icon: ForwardIcon,
      shortcut: getShortcutHint("forward"),
      section: "actions",
      priority: 1,
      keywords: ["forward", "send", "share"],
      action: actions.forward,
    });
  }

  if (actions.label) {
    commands.push({
      id: "mail-label",
      label: t(i18n)`Label`,
      icon: TagIcon,
      shortcut: getShortcutHint("label"),
      section: "actions",
      priority: 2,
      keywords: ["label", "tag", "categorize"],
      action: actions.label,
    });
  }

  if (actions.addToSplit) {
    commands.push({
      id: "mail-add-to-split",
      label: t(i18n)`Add senders to split`,
      icon: SplitIcon,
      section: "actions",
      priority: 3,
      keywords: ["split", "sender", "tab", "inbox"],
      action: actions.addToSplit,
    });
  }

  if (actions.move) {
    commands.push({
      id: "mail-move",
      label: t(i18n)`Move`,
      icon: FolderInputIcon,
      shortcut: getShortcutHint("move"),
      section: "actions",
      priority: 3,
      keywords: ["move", "folder"],
      action: actions.move,
    });
  }

  if (hasUnread && actions.markRead) {
    commands.push({
      id: "mail-mark-read",
      label: t(i18n)`${plural(targetCount, {
        one: "Mark as read",
        other: "Mark # as read",
      })}`,
      icon: MailOpenIcon,
      shortcut: getShortcutHint("toggleRead"),
      section: "actions",
      priority: 1,
      keywords: ["read", "seen", "open"],
      action: actions.markRead,
    });
  }

  if (hasRead && actions.markUnread) {
    commands.push({
      id: "mail-mark-unread",
      label: t(i18n)`${plural(targetCount, {
        one: "Mark as unread",
        other: "Mark # as unread",
      })}`,
      icon: MailIcon,
      // U toggles: with any unread message selected it marks read instead.
      shortcut: hasUnread ? undefined : getShortcutHint("toggleRead"),
      section: "actions",
      priority: 2,
      keywords: ["unread", "unseen", "new"],
      action: actions.markUnread,
    });
  }

  if (actions.openSnooze) {
    commands.push({
      id: "mail-snooze",
      label: t(i18n)`${plural(targetCount, {
        one: "Remind me",
        other: "Remind me about # conversations",
      })}`,
      icon: Clock3Icon,
      shortcut: getShortcutHint("snooze"),
      section: "actions",
      priority: 3,
      keywords: ["remind", "snooze", "later"],
      action: actions.openSnooze,
      closeOnSelect: false,
    });
  }

  if (actions.unmute) {
    commands.push({
      id: "mail-unmute",
      label: t(i18n)`${plural(targetCount, {
        one: "Unmute",
        other: "Unmute # conversations",
      })}`,
      icon: BellIcon,
      shortcut: getShortcutHint("toggleMute"),
      section: "actions",
      priority: 3,
      keywords: ["unmute", "mute", "replies", "inbox"],
      action: actions.unmute,
    });
  } else if (actions.mute) {
    commands.push({
      id: "mail-mute",
      label: t(i18n)`${plural(targetCount, {
        one: "Mute",
        other: "Mute # conversations",
      })}`,
      icon: BellOffIcon,
      shortcut: getShortcutHint("toggleMute"),
      section: "actions",
      priority: 3,
      keywords: ["mute", "silence", "ignore", "replies", "thread"],
      action: actions.mute,
    });
  }

  if (targetCount === 1 && actions.translate) {
    commands.push({
      id: "mail-translate",
      label: t(i18n)`Translate`,
      icon: LanguagesIcon,
      shortcut: getShortcutHint("translate"),
      section: "actions",
      priority: 4,
      keywords: ["translate", "language", "original"],
      action: actions.translate,
    });
  }

  if (targetCount === 1 && actions.createEvent) {
    commands.push({
      id: "mail-create-event",
      label: t(i18n)`Create event`,
      icon: CalendarPlusIcon,
      shortcut: getShortcutHint("createEvent"),
      section: "actions",
      priority: 4,
      keywords: ["event", "calendar", "meeting", "invite", "schedule"],
      action: actions.createEvent,
    });
  }

  if (actions.toggleCalendar) {
    commands.push({
      id: "mail-calendar",
      label: t(i18n)`Calendar`,
      icon: CalendarDaysIcon,
      shortcut: getShortcutHint("toggleCalendar"),
      section: "actions",
      priority: 15,
      keywords: ["calendar", "day", "week", "agenda", "events"],
      action: actions.toggleCalendar,
    });
  }

  if (targetCount === 1 && actions.writeWithAi) {
    commands.push({
      id: "mail-write-with-ai",
      label: t(i18n)`Write with AI`,
      description: t(i18n)`Write a reply with AI`,
      icon: SparklesIcon,
      shortcut: getShortcutHint("writeWithAiReply"),
      section: "actions",
      priority: 4,
      keywords: ["ai", "write", "reply", "draft", "compose"],
      action: actions.writeWithAi,
    });
  }

  if (targetCount === 1 && actions.copyEmail) {
    commands.push({
      id: "mail-copy-email",
      label: t(i18n)`Copy email with details`,
      icon: CopyIcon,
      shortcut: getShortcutHint("copyEmail"),
      section: "actions",
      priority: 4,
      keywords: ["copy", "clipboard", "sender", "details"],
      action: actions.copyEmail,
    });
  }

  if (targetCount === 1 && actions.openLinksAndAttachments) {
    commands.push({
      id: "mail-open-links-and-attachments",
      label: t(i18n)`Open links & attachments`,
      icon: LinkIcon,
      shortcut: getShortcutHint("openLinksAndAttachments"),
      section: "actions",
      priority: 4,
      keywords: ["link", "links", "attachment", "attachments", "open", "file"],
      action: actions.openLinksAndAttachments,
    });
  }

  if (targetCount === 1 && actions.print) {
    commands.push({
      id: "mail-print",
      label: t(i18n)`Print`,
      icon: PrinterIcon,
      shortcut: getShortcutHint("print"),
      section: "actions",
      priority: 4,
      keywords: ["print", "pdf", "save as pdf"],
      action: actions.print,
    });
  }

  if (actions.toggleAutoSummarize) {
    commands.push({
      id: "mail-auto-summarize",
      label: autoSummarize
        ? t(i18n)`Turn off Auto Summarize`
        : t(i18n)`Turn on Auto Summarize`,
      icon: SparklesIcon,
      shortcut: getShortcutHint("toggleAutoSummarize"),
      section: "settings",
      priority: 50,
      keywords: ["auto summarize", "summary", "summarize", "ai", "tldr"],
      action: actions.toggleAutoSummarize,
    });
  }

  if (targetCount === 1 && actions.comment) {
    commands.push({
      id: "mail-comment",
      label: t(i18n)`Comment`,
      icon: MessageSquareIcon,
      shortcut: getShortcutHint("openTeamComments"),
      section: "actions",
      priority: 4,
      keywords: ["comment", "share", "team", "internal", "mention"],
      action: actions.comment,
    });
  }

  if (actions.trash) {
    commands.push({
      id: "mail-delete",
      label: t(i18n)`${plural(targetCount, {
        one: "Trash",
        other: "Trash # conversations",
      })}`,
      icon: Trash2Icon,
      shortcut: getShortcutHint("delete"),
      section: "actions",
      priority: 10,
      keywords: ["delete", "trash", "remove"],
      action: actions.trash,
    });
  }

  if (actions.markSpam) {
    commands.push({
      id: "mail-mark-spam",
      label: t(i18n)`Mark spam`,
      icon: ShieldAlertIcon,
      shortcut: getShortcutHint("markSpam"),
      section: "actions",
      priority: 11,
      keywords: ["spam", "junk", "report"],
      action: actions.markSpam,
    });
  }

  if (targetCount === 1 && actions.unsubscribe) {
    commands.push({
      id: "mail-unsubscribe",
      label: unsubscribeLabel ?? t(i18n)`Unsubscribe`,
      shortcut: getShortcutHint("unsubscribe"),
      icon: MailXIcon,
      section: "actions",
      priority: 12,
      keywords: ["unsubscribe", "block", "newsletter", "sender"],
      action: actions.unsubscribe,
      disabled: isUnsubscribeDisabled,
    });
  }

  if (targetCount === 1 && actions.toggleAutoArchive) {
    commands.push({
      id: "mail-auto-archive",
      shortcut: getShortcutHint("toggleAutoArchive"),
      label: isAutoArchived
        ? t(i18n)`Disable auto archive`
        : t(i18n)`Auto archive future emails`,
      icon: isAutoArchived ? ArchiveRestoreIcon : ArchiveIcon,
      section: "actions",
      priority: 13,
      keywords: ["auto archive", "future", "sender"],
      action: actions.toggleAutoArchive,
      disabled: isAutoArchiveDisabled,
    });
  }

  if (targetCount === 1 && actions.openExternal) {
    commands.push({
      id: "mail-open-external",
      label: openExternalLabel ?? t(i18n)`Open in email provider`,
      icon: ExternalLinkIcon,
      shortcut: getShortcutHint("openExternal"),
      section: "actions",
      priority: 14,
      keywords: ["open", "external", "provider", "gmail", "outlook"],
      action: actions.openExternal,
    });
  }

  if (actions.star) {
    commands.push({
      id: "mail-star",
      label: allStarred
        ? t(i18n)`${plural(targetCount, {
            one: "Unstar",
            other: "Unstar # conversations",
          })}`
        : t(i18n)`${plural(targetCount, {
            one: "Star",
            other: "Star # conversations",
          })}`,
      icon: StarIcon,
      shortcut: getShortcutHint("star"),
      section: "actions",
      keywords: ["star", "unstar", "favorite"],
      action: actions.star,
    });
  }

  return commands;
}
