import {
  ArchiveIcon,
  ForwardIcon,
  KeyboardIcon,
  PenLineIcon,
  StarIcon,
  type LucideIcon,
} from "lucide-react";
import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { Command, CommandSection } from "@/lib/commands/types";
import { createClientLogger } from "@/utils/logger-client";

const logger = createClientLogger("shortcuts");

/**
 * `global` bindings are active anywhere the app mounts a `ShortcutsProvider`.
 * `mail` bindings are only active where the mail scope is enabled, so they are
 * inert on the rest of the app.
 *
 * `calendar` and `compose` are focus scopes: their keys only fire while focus
 * is inside the matching zone (`[data-shortcut-zone="calendar"]`, the mail
 * screen's calendar panel, or `[data-shortcut-zone="compose"]`, a draft), and
 * `mail` keys stand down inside the calendar zone. So the calendar may reuse
 * N, P and T, and a draft may reuse a key the mail list binds.
 */
export type ShortcutScope = "global" | "mail" | "calendar" | "compose";

/** Every surface that binds mail keys also needs the global ones. */
export const MAIL_SHORTCUT_SCOPES: readonly ShortcutScope[] = [
  "global",
  "mail",
  "calendar",
  "compose",
];

/** Where each focus scope's keys work; see `ShortcutScope`. */
export const SHORTCUT_ZONE_SELECTORS: Partial<Record<ShortcutScope, string>> = {
  calendar: '[data-shortcut-zone="calendar"]',
  compose: '[data-shortcut-zone="compose"], [data-compose-shortcut-owner]',
};

/** Display order of the `?` help dialog sections. */
export const SHORTCUT_GROUPS = [
  "Navigation",
  "Conversations",
  "Messages",
  "Labels",
  "Filters",
  "Compose",
  "Calendar",
  "Actions",
] as const;

export type ShortcutGroup = (typeof SHORTCUT_GROUPS)[number];

export const SHORTCUT_GROUP_LABELS: Record<ShortcutGroup, MessageDescriptor> = {
  Navigation: msg`Navigation`,
  Conversations: msg`Conversations`,
  Messages: msg`Messages`,
  Labels: msg`Labels`,
  Filters: msg`Filters`,
  Compose: msg`Compose`,
  Calendar: msg`Calendar`,
  Actions: msg`Actions`,
};

/** `g` then `a`: the second key has to land inside this window. */
export const SEQUENCE_TIMEOUT_MS = 900;

/** react-hotkeys-hook's sequence separator: `g>a` is "press g, then a". */
export const SEQUENCE_SPLIT_KEY = ">";

/**
 * A handler returns this to decline a press it was offered, for example a
 * composer key pressed in another draft. The press then stays unprevented, so
 * the next hook that binds the key (another draft, the mail screen) still
 * gets it.
 */
export const SHORTCUT_DECLINED = Symbol("shortcut declined");

/** Returns SHORTCUT_DECLINED to decline; any other result takes the press. */
export type ShortcutHandler = (event?: KeyboardEvent) => unknown;

export type ShortcutHandlers = Partial<Record<ShortcutId, ShortcutHandler>>;

type ShortcutPalette = {
  section: CommandSection;
  description?: MessageDescriptor;
  keywords?: readonly string[];
  priority?: number;
  icon?: LucideIcon;
};

/** Where in a scope a key acts. Entries without one act anywhere in it. */
export type ShortcutSurface = "composer";

export type ShortcutEntry = {
  id: string;
  /**
   * react-hotkeys-hook hotkey strings, matched against `event.key` so they
   * follow the character the user typed rather than the physical key.
   */
  keys: readonly string[];
  scope: ShortcutScope;
  group: ShortcutGroup;
  label: MessageDescriptor;
  /** Overrides the keys rendered in the help dialog and the palette. */
  display?: readonly string[];
  /**
   * Extra bindings for keyboards where the primary key sits behind Shift,
   * Option or AltGr (German, French and Nordic layouts), picked from keys
   * nothing else uses. Shown beside the primary key in the help dialog. A
   * physical key name such as `semicolon` matches the key in that position
   * (`event.code`), which is Ö on a German or Swedish keyboard.
   */
  alternates?: readonly string[];
  /**
   * Binds the keys only as written, without the Shift form other layouts need
   * for a symbol. Set where that Shift form is another entry's key on such a
   * layout: German ⌘; is ⌘⇧, (Discard draft).
   */
  exactKeys?: boolean;
  /** Fires even while typing. Only for modifier combos and Escape. */
  allowWhileTyping?: boolean;
  /** Only available in the Electron shell, never in a browser tab. */
  desktopOnly?: boolean;
  /** Handles the key before rich text editors can consume it. */
  capture?: boolean;
  /**
   * `composer` keys only act while focus is inside a compose form, so they may
   * reuse a key the mail list binds: the two never act on the same press.
   */
  surface?: ShortcutSurface;
  /**
   * Entries that may own the same key. Only one of them acts on a press: the
   * dispatcher tries them in registry order and each one's focus guard picks
   * where it applies (Tab cycles splits in the list, suggestions or links in
   * an open conversation).
   */
  sharesKeyWith?: readonly string[];
  /**
   * Handled by the message editor itself while the caret is in it; listed so
   * help and tooltips show it, never bound by `useShortcuts`. It can only
   * clash with keys that also fire while typing.
   */
  inEditor?: boolean;
  /** Present means the entry shows in ⌘K once a handler is registered. */
  palette?: ShortcutPalette;
  /**
   * Listed in the `?` help dialog only. A component that owns the key (such
   * as a picker) handles it itself, so it is never bound on the page and
   * never counts as a conflict.
   */
  displayOnly?: boolean;
  /** Fallback when no handler is injected at the call site. */
  action?: ShortcutHandler;
};

const SHORTCUT_DEFINITIONS = [
  // Navigation
  {
    id: "next",
    keys: ["j", "arrowdown"],
    scope: "mail",
    group: "Navigation",
    label: msg`Next conversation`,
  },
  {
    id: "previous",
    keys: ["k", "arrowup"],
    scope: "mail",
    group: "Navigation",
    label: msg`Previous conversation`,
  },
  {
    id: "jumpToTop",
    keys: ["mod+arrowup"],
    scope: "mail",
    group: "Navigation",
    label: msg`Jump to top`,
  },
  {
    id: "jumpToBottom",
    keys: ["mod+arrowdown"],
    scope: "mail",
    group: "Navigation",
    label: msg`Jump to bottom`,
  },
  {
    id: "open",
    keys: ["enter"],
    scope: "mail",
    group: "Navigation",
    label: msg`Open conversation / reply all`,
  },
  {
    id: "backToList",
    keys: ["escape"],
    scope: "mail",
    group: "Navigation",
    label: msg`Back`,
    allowWhileTyping: true,
  },
  {
    id: "scrollDown",
    keys: ["space"],
    scope: "mail",
    group: "Navigation",
    label: msg`Scroll down`,
  },
  {
    id: "scrollUp",
    keys: ["shift+space"],
    scope: "mail",
    group: "Navigation",
    label: msg`Scroll up`,
  },
  {
    id: "nextSplit",
    keys: ["tab"],
    scope: "mail",
    group: "Navigation",
    label: msg`Next split`,
    sharesKeyWith: ["nextInstantReply", "nextLinkOrDate"],
  },
  {
    id: "previousSplit",
    keys: ["shift+tab"],
    scope: "mail",
    group: "Navigation",
    label: msg`Previous split`,
    sharesKeyWith: ["previousInstantReply", "previousLinkOrDate"],
  },
  {
    id: "goToInbox",
    keys: ["g>i"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Inbox`,
  },
  {
    id: "goToOther",
    keys: ["g>o"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Other`,
  },
  {
    id: "goToStarred",
    keys: ["g>s"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Starred`,
  },
  {
    id: "goToDrafts",
    keys: ["g>d"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Drafts`,
  },
  {
    id: "goToSent",
    keys: ["g>t"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Sent`,
  },
  {
    id: "goToDone",
    keys: ["g>e"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Done`,
  },
  {
    id: "goToReminders",
    keys: ["g>h"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Reminders`,
  },
  {
    // Superhuman has no key for its scheduled view; U for "upcoming".
    id: "goToScheduled",
    keys: ["g>u"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Scheduled`,
  },
  {
    id: "goToMuted",
    keys: ["g>m"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Muted`,
  },
  {
    id: "goToSnippets",
    keys: ["g>;"],
    alternates: ["g>n"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Snippets`,
  },
  {
    id: "goToSpam",
    keys: ["g>!"],
    alternates: ["g>p"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Spam`,
  },
  {
    id: "goToTrash",
    keys: ["g>#"],
    alternates: ["g>b"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Trash`,
  },
  {
    id: "goToAllMail",
    keys: ["g>a"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to All Mail`,
  },
  {
    id: "goToLabel",
    keys: ["g>l"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to label`,
  },
  {
    id: "switchAccount",
    keys: [
      "mod+1",
      "mod+2",
      "mod+3",
      "mod+4",
      "mod+5",
      "mod+6",
      "mod+7",
      "mod+8",
      "mod+9",
    ],
    display: ["modorctrl+1–9"],
    scope: "mail",
    group: "Navigation",
    label: msg`Switch account`,
    allowWhileTyping: true,
    desktopOnly: true,
  },
  {
    id: "switchAllAccounts",
    keys: ["mod+0"],
    display: ["modorctrl+0"],
    scope: "mail",
    group: "Navigation",
    label: msg`All accounts`,
    allowWhileTyping: true,
    desktopOnly: true,
  },
  // Handled by the desktop app's View menu; listed so help and tooltips show them.
  {
    id: "goBack",
    keys: ["mod+["],
    display: ["modorctrl+["],
    scope: "mail",
    group: "Navigation",
    label: msg`Go back`,
    desktopOnly: true,
  },
  {
    id: "goForward",
    keys: ["mod+]"],
    display: ["modorctrl+]"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go forward`,
    desktopOnly: true,
  },
  {
    // Superhuman uses G A for All Mail.
    id: "backToApp",
    keys: ["g>z"],
    scope: "mail",
    group: "Navigation",
    label: msg`Back to the app`,
  },
  {
    id: "openExternal",
    keys: ["g>g"],
    scope: "mail",
    group: "Navigation",
    label: msg`Open in email provider`,
  },
  {
    id: "copyPageLink",
    keys: ["ctrl+/"],
    scope: "mail",
    group: "Navigation",
    label: msg`Copy page link`,
  },
  {
    // Never while typing, in the composer or with text selected in the reader.
    id: "showFolders",
    keys: ["arrowleft"],
    scope: "mail",
    group: "Navigation",
    label: msg`Show folders`,
  },
  {
    // Handled by the folders sidebar while it has focus, so no handler binds
    // it here; listed so the help dialog shows how to leave the sidebar.
    id: "hideFolders",
    keys: ["arrowright"],
    display: ["arrowright", "escape"],
    scope: "mail",
    group: "Navigation",
    label: msg`Back from folders`,
  },
  {
    id: "commandPalette",
    keys: ["mod+k"],
    scope: "global",
    group: "Actions",
    label: msg`Command palette`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "search",
    keys: ["/"],
    alternates: ["shift+g"],
    scope: "mail",
    group: "Actions",
    label: msg`Search`,
  },
  // Conversations
  {
    id: "archive",
    keys: ["e"],
    scope: "mail",
    group: "Conversations",
    label: msg`Mark done`,
    palette: {
      section: "actions",
      description: msg`Mark the current email done`,
      keywords: ["done", "archive", "remove"],
      priority: 0,
      icon: ArchiveIcon,
    },
  },
  {
    id: "markNotDone",
    keys: ["shift+e"],
    scope: "mail",
    group: "Conversations",
    label: msg`Mark not done`,
  },
  {
    id: "snooze",
    keys: ["h"],
    scope: "mail",
    group: "Conversations",
    label: msg`Remind me`,
  },
  {
    // Handled inside the Remind me page of ⌘K, where Tab cannot reach the
    // list's split cycling. No key is bound here; the entry documents it.
    id: "toggleRemindMode",
    keys: [],
    display: ["tab"],
    scope: "mail",
    group: "Conversations",
    label: msg`Remind me: only if no reply / regardless`,
  },
  {
    id: "star",
    keys: ["s"],
    scope: "mail",
    group: "Conversations",
    label: msg`Star / unstar`,
    palette: {
      section: "actions",
      keywords: ["star", "unstar"],
      icon: StarIcon,
    },
  },
  {
    id: "toggleRead",
    keys: ["u"],
    scope: "mail",
    group: "Conversations",
    label: msg`Mark read or unread`,
  },
  {
    // `#` sits behind shift on US layouts and in front of it on others.
    id: "delete",
    keys: ["shift+#", "#"],
    alternates: ["shift+x"],
    display: ["#"],
    scope: "mail",
    group: "Conversations",
    label: msg`Trash`,
  },
  {
    // `!` sits behind shift on US layouts and in front of it on others.
    id: "markSpam",
    keys: ["shift+!", "!"],
    alternates: ["shift+b"],
    display: ["!"],
    scope: "mail",
    group: "Conversations",
    label: msg`Mark spam`,
  },
  {
    // Superhuman's mute: done now, and later replies skip the inbox.
    id: "toggleMute",
    keys: ["shift+m"],
    scope: "mail",
    group: "Conversations",
    label: msg`Mute / unmute`,
  },
  {
    id: "unsubscribe",
    keys: ["mod+u"],
    display: ["modorctrl+u"],
    scope: "mail",
    group: "Conversations",
    label: msg`Unsubscribe or block sender`,
  },
  {
    // Inbox Zero only. Superhuman's Shift+E is "mark not done".
    id: "toggleAutoArchive",
    keys: ["shift+a"],
    scope: "mail",
    group: "Conversations",
    label: msg`Toggle auto archive for sender`,
  },
  {
    id: "select",
    keys: ["x"],
    scope: "mail",
    group: "Conversations",
    label: msg`Select conversation`,
  },
  {
    // Superhuman's ⌘A: from the focused conversation to the end of the list.
    // Inside a focused reader it selects the email's text instead.
    id: "selectAllFromHere",
    keys: ["mod+a"],
    scope: "mail",
    group: "Conversations",
    label: msg`Select all from here`,
  },
  {
    // Every conversation in the view, including ones not loaded yet: the
    // next Done, Trash, Mark read or Mark unread runs on the server for all
    // of them; other actions are refused rather than run on loaded rows.
    id: "selectAll",
    keys: ["mod+shift+a"],
    scope: "mail",
    group: "Conversations",
    label: msg`Select all`,
  },
  {
    id: "extendSelectionDown",
    keys: ["shift+arrowdown", "shift+j"],
    scope: "mail",
    group: "Conversations",
    label: msg`Add to selection (down)`,
  },
  {
    id: "extendSelectionUp",
    keys: ["shift+arrowup", "shift+k"],
    scope: "mail",
    group: "Conversations",
    label: msg`Add to selection (up)`,
  },
  {
    id: "moreActions",
    keys: ["."],
    scope: "mail",
    group: "Conversations",
    label: msg`More actions`,
  },
  {
    id: "undo",
    keys: ["z"],
    scope: "mail",
    group: "Actions",
    label: msg`Undo`,
  },
  // Messages
  {
    id: "reply",
    keys: ["r"],
    scope: "mail",
    group: "Messages",
    label: msg`Reply`,
  },
  {
    id: "replyAll",
    keys: ["a"],
    scope: "mail",
    group: "Messages",
    label: msg`Reply all`,
  },
  {
    id: "forward",
    keys: ["f"],
    scope: "mail",
    group: "Messages",
    label: msg`Forward`,
    palette: {
      section: "actions",
      keywords: ["forward", "send", "share"],
      priority: 4,
      icon: ForwardIcon,
    },
  },
  {
    id: "expandMessage",
    keys: ["o"],
    scope: "mail",
    group: "Messages",
    label: msg`Expand message`,
  },
  {
    id: "expandAllMessages",
    keys: ["shift+o"],
    scope: "mail",
    group: "Messages",
    label: msg`Expand all messages`,
  },
  {
    id: "nextMessage",
    keys: ["n"],
    scope: "mail",
    group: "Messages",
    label: msg`Next message`,
  },
  {
    // Superhuman's P; Shift+N stays as an alias.
    id: "previousMessage",
    keys: ["p", "shift+n"],
    scope: "mail",
    group: "Messages",
    label: msg`Previous message`,
  },
  {
    id: "openTeamComments",
    keys: ["m"],
    scope: "mail",
    group: "Messages",
    label: msg`Comment`,
  },
  {
    id: "translate",
    keys: ["shift+t"],
    scope: "mail",
    group: "Messages",
    label: msg`Translate / show original`,
  },
  // Tab in an open conversation: Instant Reply's suggestions when they show,
  // otherwise the links and dates of the focused message, as in Superhuman.
  {
    id: "nextInstantReply",
    keys: ["tab"],
    scope: "mail",
    group: "Messages",
    label: msg`Instant Reply: next suggestion`,
    sharesKeyWith: ["nextSplit", "nextLinkOrDate"],
  },
  {
    id: "previousInstantReply",
    keys: ["shift+tab"],
    scope: "mail",
    group: "Messages",
    label: msg`Instant Reply: previous suggestion`,
    sharesKeyWith: ["previousSplit", "previousLinkOrDate"],
  },
  {
    id: "nextLinkOrDate",
    keys: ["tab"],
    scope: "mail",
    group: "Messages",
    label: msg`Cycle through links & dates`,
    sharesKeyWith: ["nextSplit", "nextInstantReply"],
  },
  {
    id: "previousLinkOrDate",
    keys: ["shift+tab"],
    scope: "mail",
    group: "Messages",
    label: msg`Cycle back through links & dates`,
    sharesKeyWith: ["previousSplit", "previousInstantReply"],
  },
  {
    id: "toggleAutoSummarize",
    keys: ["i"],
    scope: "mail",
    group: "Messages",
    label: msg`Auto Summarize`,
  },
  {
    // Also from the inline reply's fields, so the browser's Open File never
    // opens over a conversation; see `entryAppliesTo` for the composer window.
    // In the message editor ⌘O is the composer's text colour instead.
    id: "openLinksAndAttachments",
    keys: ["mod+o"],
    display: ["modorctrl+o"],
    scope: "mail",
    group: "Messages",
    label: msg`Open links & attachments`,
    allowWhileTyping: true,
    sharesKeyWith: ["textColor"],
  },
  {
    // Prints the conversation, from the inline reply too, never the app page.
    id: "print",
    keys: ["mod+p"],
    display: ["modorctrl+p"],
    scope: "mail",
    group: "Messages",
    label: msg`Print`,
    allowWhileTyping: true,
  },
  {
    // Inbox Zero only. Superhuman's Shift+C opens a new message.
    id: "copyEmail",
    keys: ["shift+d"],
    scope: "mail",
    group: "Messages",
    label: msg`Copy email with details`,
  },
  // Labels
  {
    id: "label",
    keys: ["l"],
    scope: "mail",
    group: "Labels",
    label: msg`Add or remove label`,
  },
  {
    id: "move",
    keys: ["v"],
    scope: "mail",
    group: "Labels",
    label: msg`Move`,
  },
  {
    id: "removeLabel",
    keys: ["y"],
    scope: "mail",
    group: "Labels",
    label: msg`Remove label`,
  },
  {
    id: "removeLabelNext",
    keys: ["["],
    alternates: ["shift+q"],
    scope: "mail",
    group: "Labels",
    label: msg`Remove label, next`,
  },
  {
    id: "removeLabelPrevious",
    keys: ["]"],
    alternates: ["shift+w"],
    scope: "mail",
    group: "Labels",
    label: msg`Remove label, previous`,
  },
  {
    id: "removeAllLabels",
    keys: ["shift+y"],
    scope: "mail",
    group: "Labels",
    label: msg`Remove all labels`,
  },
  // Filters
  {
    id: "filterUnread",
    keys: ["shift+u"],
    scope: "mail",
    group: "Filters",
    label: msg`Unread`,
  },
  {
    id: "filterStarred",
    keys: ["shift+s"],
    scope: "mail",
    group: "Filters",
    label: msg`Starred`,
  },
  {
    id: "filterImportant",
    keys: ["shift+i"],
    scope: "mail",
    group: "Filters",
    label: msg`Important`,
  },
  {
    // Superhuman documents both on Shift+R: No Reply in the conversation
    // list, Pop Out Reply with a conversation open. One entry, and the mail
    // screen's handler picks by context.
    id: "filterNoReplyOrPopOutReply",
    keys: ["shift+r"],
    scope: "mail",
    group: "Filters",
    label: msg`No Reply (list) / Pop-out reply (open conversation)`,
  },
  // Actions
  {
    id: "toggleLayout",
    keys: ["shift+v"],
    scope: "mail",
    group: "Actions",
    label: msg`List view / split view`,
  },
  {
    id: "togglePreview",
    keys: ["shift+p"],
    scope: "mail",
    group: "Actions",
    label: msg`Short / expanded preview text`,
  },
  {
    id: "help",
    keys: ["shift+?", "?"],
    alternates: ["shift+z"],
    display: ["?"],
    scope: "mail",
    group: "Actions",
    label: msg`Keyboard shortcuts`,
    palette: {
      section: "settings",
      keywords: ["shortcuts", "keyboard", "hotkeys", "help"],
      icon: KeyboardIcon,
    },
  },
  {
    // ⌘J is Write with AI, as in Superhuman, so the assistant moved to G J.
    id: "toggleAssistant",
    keys: ["g>j"],
    scope: "mail",
    group: "Actions",
    label: msg`Ask AI`,
  },
  // Compose
  {
    id: "compose",
    keys: ["c"],
    scope: "global",
    group: "Compose",
    label: msg`Compose`,
    palette: {
      section: "actions",
      keywords: ["compose", "write", "email"],
      priority: 20,
      icon: PenLineIcon,
    },
  },
  {
    // The composer already opens in its own window, so both keys open it.
    id: "composePopOut",
    keys: ["shift+c"],
    scope: "mail",
    group: "Compose",
    label: msg`Pop-out new message`,
  },
  {
    id: "replyAllPopOut",
    keys: ["shift+enter"],
    scope: "mail",
    group: "Compose",
    label: msg`Pop-out reply all`,
  },
  {
    id: "forwardPopOut",
    keys: ["shift+f"],
    scope: "mail",
    group: "Compose",
    label: msg`Pop-out forward`,
  },
  {
    id: "send",
    keys: ["mod+enter"],
    scope: "mail",
    group: "Compose",
    label: msg`Send`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "sendAndMarkDone",
    keys: ["mod+shift+enter"],
    scope: "mail",
    group: "Compose",
    label: msg`Send and mark done`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "sendLater",
    keys: ["mod+shift+l"],
    scope: "mail",
    group: "Compose",
    label: msg`Send later`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    // Inside the Send later picker only; DeliveryOptions handles the key.
    id: "sendLaterSmartSend",
    keys: ["s"],
    scope: "mail",
    group: "Compose",
    label: msg`Smart Send (in Send later)`,
    displayOnly: true,
  },
  {
    // Inside the Send later picker only; DeliveryOptions handles the key.
    id: "sendLaterCancelOnReply",
    keys: ["c"],
    scope: "mail",
    group: "Compose",
    label: msg`Cancel if they reply first (in Send later)`,
    displayOnly: true,
  },
  {
    id: "remindMe",
    keys: ["mod+shift+h"],
    scope: "mail",
    group: "Compose",
    label: msg`Remind me`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    // In a draft it writes or rewrites the draft.
    id: "writeWithAi",
    keys: ["mod+j"],
    scope: "mail",
    group: "Compose",
    label: msg`Write with AI`,
    allowWhileTyping: true,
    capture: true,
    sharesKeyWith: ["writeWithAiReply"],
  },
  {
    // On an open conversation it starts a reply with the same box open. The
    // mail screen binds it; its focus guard leaves ⌘J inside a draft to the
    // composer's `writeWithAi`, which mounts later and would otherwise never
    // see the key.
    id: "writeWithAiReply",
    keys: ["mod+j"],
    scope: "mail",
    group: "Conversations",
    label: msg`Write a reply with AI`,
    allowWhileTyping: true,
    capture: true,
    sharesKeyWith: ["writeWithAi"],
  },
  {
    // Superhuman's Attach; Cmd+Shift+A is Share Availability in a draft.
    id: "attachFiles",
    keys: ["mod+shift+u"],
    scope: "mail",
    group: "Compose",
    label: msg`Attach`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "focusTo",
    keys: ["mod+shift+o"],
    scope: "mail",
    group: "Compose",
    label: msg`To`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "focusCc",
    keys: ["mod+shift+c"],
    scope: "mail",
    group: "Compose",
    label: msg`Cc`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "focusBcc",
    keys: ["mod+shift+b"],
    scope: "mail",
    group: "Compose",
    label: msg`Bcc`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "focusFrom",
    keys: ["mod+shift+f"],
    scope: "mail",
    group: "Compose",
    label: msg`From`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "focusSubject",
    keys: ["mod+shift+s"],
    scope: "mail",
    group: "Compose",
    label: msg`Edit subject`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "focusBody",
    keys: ["mod+shift+m"],
    scope: "mail",
    group: "Compose",
    label: msg`Edit message`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "moveToBcc",
    keys: ["mod+shift+i"],
    scope: "mail",
    group: "Compose",
    label: msg`Instant Intro`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    // German layouts type ; with Shift+comma, so ⌘; there is Discard
    // draft's ⌘⇧, and snippets use ⌘Ö (the semicolon's place) instead.
    id: "insertSnippet",
    keys: ["mod+;"],
    alternates: ["mod+semicolon"],
    exactKeys: true,
    scope: "mail",
    group: "Compose",
    label: msg`Use snippet`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  // Typed in the message: the editor opens a picker for what follows.
  {
    id: "snippetInline",
    keys: [";"],
    scope: "mail",
    group: "Compose",
    label: msg`Insert snippet inline`,
    inEditor: true,
  },
  {
    id: "insertEmoji",
    keys: [":"],
    scope: "mail",
    group: "Compose",
    label: msg`Insert emoji`,
    inEditor: true,
  },
  // Formatting in the message editor (Superhuman's keys).
  {
    id: "strikethrough",
    keys: ["mod+shift+x"],
    scope: "mail",
    group: "Compose",
    label: msg`Strikethrough`,
    inEditor: true,
  },
  {
    id: "numberedList",
    keys: ["mod+shift+7"],
    scope: "mail",
    group: "Compose",
    label: msg`Numbered list`,
    inEditor: true,
  },
  {
    id: "bulletedList",
    keys: ["mod+shift+8"],
    scope: "mail",
    group: "Compose",
    label: msg`Bulleted list`,
    inEditor: true,
  },
  {
    id: "quote",
    keys: ["mod+shift+9"],
    scope: "mail",
    group: "Compose",
    label: msg`Quote`,
    inEditor: true,
  },
  // The desktop View menu's Back and Forward use the same keys. Electron runs
  // a menu accelerator only for a key the page leaves unhandled, and the
  // editor handles these while the caret is in the message.
  {
    id: "indent",
    keys: ["mod+]"],
    scope: "mail",
    group: "Compose",
    label: msg`Indent`,
    inEditor: true,
  },
  {
    id: "outdent",
    keys: ["mod+["],
    scope: "mail",
    group: "Compose",
    label: msg`Outdent`,
    inEditor: true,
  },
  {
    id: "textColor",
    keys: ["mod+o"],
    scope: "mail",
    group: "Compose",
    label: msg`Text color`,
    inEditor: true,
    sharesKeyWith: ["openLinksAndAttachments"],
  },
  {
    id: "switchToDraft",
    keys: ["mod+d"],
    scope: "mail",
    group: "Compose",
    label: msg`Switch to or from draft`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "popOutDraft",
    keys: ["mod+shift+p"],
    scope: "mail",
    group: "Compose",
    label: msg`Pop draft in or out`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    // ⌘/ only: on Windows and Linux `mod` is Ctrl, and Ctrl+/ copies the page
    // link, so there the key is the Windows (meta) key instead. Layouts that
    // type `/` with Shift (German: Shift+7) report it as meta+shift+/; on a US
    // layout that chord types `?`, so nothing there changes.
    id: "popOutDraftAndSearch",
    keys: ["meta+/", "meta+shift+/"],
    display: ["meta+/"],
    scope: "mail",
    group: "Compose",
    label: msg`Pop out draft and search`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    // German layouts report ⌘⇧, as ⌘⇧; (the comma key types ; with Shift).
    id: "discardDraft",
    keys: ["mod+shift+,", "mod+shift+<", "mod+shift+;"],
    display: ["mod+shift+,"],
    scope: "mail",
    group: "Compose",
    label: msg`Discard draft`,
    allowWhileTyping: true,
    capture: true,
    surface: "composer",
  },
  {
    id: "shareAvailability",
    keys: ["mod+shift+a"],
    scope: "compose",
    group: "Compose",
    label: msg`Share availability`,
    allowWhileTyping: true,
    capture: true,
  },
  // Calendar
  {
    // Opens the day view beside the mail and moves focus into it; pressed
    // with the mail focused while the panel is open, it closes the panel.
    id: "toggleCalendar",
    keys: ["0"],
    scope: "mail",
    group: "Calendar",
    label: msg`Calendar`,
  },
  {
    id: "createEvent",
    keys: ["b"],
    scope: "mail",
    group: "Calendar",
    label: msg`Create event`,
  },
  {
    id: "calendarToday",
    keys: ["t"],
    scope: "calendar",
    group: "Calendar",
    label: msg`Today`,
  },
  {
    id: "calendarNext",
    // Layouts that type = with shift (German, for one) send shift+=.
    keys: ["n", "=", "shift+="],
    display: ["n", "="],
    scope: "calendar",
    group: "Calendar",
    label: msg`Next day or week`,
  },
  {
    id: "calendarPrevious",
    keys: ["p", "-"],
    scope: "calendar",
    group: "Calendar",
    label: msg`Previous day or week`,
  },
  {
    // 0 again (Superhuman's 0 then 0) or 2.
    id: "calendarWeekView",
    keys: ["0", "2"],
    scope: "calendar",
    group: "Calendar",
    label: msg`Week view`,
  },
  {
    id: "calendarBack",
    keys: ["escape"],
    scope: "calendar",
    group: "Calendar",
    label: msg`Back to mail`,
  },
] as const satisfies readonly ShortcutEntry[];

export type ShortcutId = (typeof SHORTCUT_DEFINITIONS)[number]["id"];

/** The single source of truth behind key handling, `?` help and ⌘K. */
export const SHORTCUTS: readonly ShortcutEntry[] = SHORTCUT_DEFINITIONS;

const SHORTCUTS_BY_ID = new Map(SHORTCUTS.map((entry) => [entry.id, entry]));

export type ShortcutConflict = {
  key: string;
  ids: string[];
};

type ShortcutKeyOwner = {
  id: string;
  scope: ShortcutScope;
  surface?: ShortcutSurface;
  viaPrefix: boolean;
  sharesKeyWith: readonly string[];
  /** Fires while the caret is in a text field or the message editor. */
  whileTyping: boolean;
  inEditor: boolean;
};

/** Marks where a `composer` key may act: inside a compose form or its owner. */
export const COMPOSER_SURFACE_SELECTOR = "form, [data-compose-shortcut-owner]";

/** False when a `composer` key is pressed outside any compose form. */
export function isOnShortcutSurface(
  entry: Pick<ShortcutEntry, "surface">,
  target: EventTarget | null,
): boolean {
  if (entry.surface !== "composer") return true;
  return (
    target instanceof Element &&
    Boolean(target.closest(COMPOSER_SURFACE_SELECTOR))
  );
}

export function getShortcut(id: ShortcutId): ShortcutEntry {
  const entry = SHORTCUTS_BY_ID.get(id);
  if (!entry) throw new Error(`Unknown shortcut: ${id}`);
  return entry;
}

export function getShortcutsForScopes(
  scopes: readonly ShortcutScope[],
  { isDesktopApp = false }: { isDesktopApp?: boolean } = {},
): ShortcutEntry[] {
  return SHORTCUTS.filter(
    (entry) =>
      scopes.includes(entry.scope) && (!entry.desktopOnly || isDesktopApp),
  );
}

/** Feeds the `?` help dialog so it can never drift from the handlers. */
export function getShortcutGroups(
  scopes: readonly ShortcutScope[],
  options: { isDesktopApp?: boolean } = {},
): { group: ShortcutGroup; shortcuts: ShortcutEntry[] }[] {
  const entries = getShortcutsForScopes(scopes, options);

  return SHORTCUT_GROUPS.map((group) => ({
    group,
    shortcuts: entries.filter((entry) => entry.group === group),
  })).filter(({ shortcuts }) => shortcuts.length > 0);
}

/** The keys as shown to the user, e.g. `⌘K`, `J / ↓`, `G A`. */
export function formatShortcutKeys(entry: ShortcutEntry): string {
  const keys = entry.display ?? entry.keys;
  return keys.map(formatKey).join(" / ");
}

export function getShortcutHint(id: ShortcutId): string {
  return formatShortcutKeys(getShortcut(id));
}

/**
 * One label per key of the first binding, e.g. `["⌘", "shift", "enter"]`, for
 * surfaces that render a key per block. Modifiers are spelled out because the
 * stacked symbols (`⌘⇧↵`) are unreadable at tooltip size.
 */
export function getShortcutKeyLabels(id: ShortcutId): string[] {
  const entry = getShortcut(id);
  const [binding] = entry.display ?? entry.keys;

  return binding
    .split(SEQUENCE_SPLIT_KEY)
    .flatMap((step) => step.split("+"))
    .map((token) => formatKeyToken(token, true));
}

/**
 * The alternates as shown in the help dialog, e.g. `⇧Q` or `⌘Ö`, or null when
 * the entry has none that works here. `layoutMap` (from
 * `navigator.keyboard.getLayoutMap()`) names physical keys after the
 * character the user's own layout prints there. A physical-key alternate only
 * fires where that key types a non-ASCII letter (see `matchesTypedKey`), so it
 * is left out where the layout prints ASCII there (`;` on US, `m` on French).
 * Without a layout map (Safari, Firefox) it is shown only when `language`
 * suggests a layout with a letter there (German, Swedish, Finnish, Norwegian,
 * Danish).
 */
export function formatShortcutAlternates(
  entry: ShortcutEntry,
  layoutMap?: ReadonlyMap<string, string>,
  language: string | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator.language,
): string | null {
  if (!entry.alternates?.length) return null;
  const shown = entry.alternates.flatMap((key) => {
    const steps: string[] = [];
    for (const step of key.split(SEQUENCE_SPLIT_KEY)) {
      const tokens: string[] = [];
      for (const token of step.split("+")) {
        const label = formatPhysicalKeyToken(token, layoutMap, language);
        if (label === null) return [];
        tokens.push(label);
      }
      steps.push(tokens.join(""));
    }
    return [steps.join(" ")];
  });
  return shown.length ? shown.join(" / ") : null;
}

/**
 * Every hotkey string an entry answers to: its keys, its alternates, and the
 * same symbols typed with the modifiers other layouts need for them. On a
 * German keyboard `/` is Shift+7 and `[` is Option+5 (AltGr+8 on Windows), so
 * `/` also binds `shift+/` and `[` also binds `alt+[` and `ctrl+alt+[`. The
 * extra forms never fire on a US layout, where those combinations type a
 * different character.
 */
export function getShortcutBindings(entry: ShortcutEntry): string[] {
  const bindings = new Set<string>();
  for (const key of [...entry.keys, ...(entry.alternates ?? [])])
    for (const binding of entry.exactKeys ? [key] : layoutVariants(key))
      bindings.add(binding);
  return [...bindings];
}

/**
 * Hotkeys match modifiers exactly, so a symbol typed with shift (`!` on a US
 * layout) is registered both ways, as the single-key `!` and `#` entries are.
 */
export function sequenceTailKeys(tail: string): string[] {
  return /^[a-z0-9]$/.test(tail) ? [tail] : [tail, `shift+${tail}`];
}

/**
 * Every sequence the registry defines, as tail key to prefixes. A tail of
 * one of these after its prefix is never a key on its own, even where the
 * screen leaves that sequence unbound (G then # in All accounts), so it can
 * never fall through to the single-key Trash.
 */
export function finishesRegistrySequence(key: string, prefix: string) {
  registrySequenceTails ??= buildRegistrySequenceTails();
  return registrySequenceTails.get(key)?.has(prefix) ?? false;
}

let registrySequenceTails: Map<string, Set<string>> | undefined;

function buildRegistrySequenceTails() {
  const tails = new Map<string, Set<string>>();
  for (const entry of SHORTCUTS)
    for (const key of getShortcutBindings(entry)) {
      const [prefix, tail] = key.split(SEQUENCE_SPLIT_KEY);
      if (tail === undefined) continue;
      for (const tailKey of sequenceTailKeys(tail)) {
        const prefixes = tails.get(tailKey) ?? new Set<string>();
        prefixes.add(prefix);
        tails.set(tailKey, prefixes);
      }
    }
  return tails;
}

/** Physical key names (`event.code`, lowercased) an alternate may bind. */
const PHYSICAL_KEY_NAMES = new Set([
  "semicolon",
  "quote",
  "bracketleft",
  "bracketright",
  "backslash",
  "backquote",
  "comma",
  "period",
  "slash",
  "minus",
  "equal",
]);

/**
 * What a physical key prints on common layouts with letters there, by
 * language, for browsers that cannot report the user's own layout.
 */
const PHYSICAL_KEY_LABELS_BY_LANGUAGE: Record<
  string,
  Record<string, string>
> = {
  de: { semicolon: "Ö", quote: "Ä", bracketleft: "Ü" },
  sv: { semicolon: "Ö", quote: "Ä", bracketleft: "Å" },
  fi: { semicolon: "Ö", quote: "Ä", bracketleft: "Å" },
  nb: { semicolon: "Ø", quote: "Æ", bracketleft: "Å" },
  nn: { semicolon: "Ø", quote: "Æ", bracketleft: "Å" },
  no: { semicolon: "Ø", quote: "Æ", bracketleft: "Å" },
  da: { semicolon: "Æ", quote: "Ø", bracketleft: "Å" },
};

const LAYOUT_SYMBOL = /^[!-/:-@[-`{-~]$/;
const PRINTABLE_ASCII = /^[ -~]$/;

/**
 * Whether a key press really is the hotkey the matcher reported. The matcher
 * also accepts a letter by its physical position, so on a German keyboard,
 * where Y and Z swap places, Z would run both undo and the Y shortcut, and on
 * a French one A would also run Q's. A press is only taken by position when
 * the layout types no Latin character there (Cyrillic, Greek), and a
 * physical-key alternate only when its key types something no binding uses
 * (Ö rather than `;` or a letter).
 */
export function matchesTypedKey(
  event: Pick<KeyboardEvent, "key" | "code">,
  hotkey: string,
): boolean {
  if (hotkey.includes(SEQUENCE_SPLIT_KEY)) return true;
  const tokens = hotkey.toLowerCase().split("+");
  const key = tokens.at(-1) ?? "";
  const typed = event.key ?? "";
  const typedAscii = PRINTABLE_ASCII.test(typed);

  if (PHYSICAL_KEY_NAMES.has(key))
    return (event.code ?? "").toLowerCase() === key && !typedAscii;
  if (key.length !== 1) return true;
  // ⌘ and Ctrl combinations go by position, as the browser's own do: on a
  // French keyboard the digits need Shift, yet ⌘1 still switches account.
  if (
    tokens.some((token) => ["mod", "meta", "ctrl", "control"].includes(token))
  )
    return true;
  return !typedAscii || typed.toLowerCase() === key;
}

/** Feeds ⌘K: an entry appears once its handler is registered. */
export function buildShortcutPaletteCommands(
  handlers: ShortcutHandlers,
  i18n: I18n,
): Command[] {
  const commands: (Command & { priority: number })[] = [];

  for (const entry of SHORTCUTS) {
    const palette = entry.palette;
    if (!palette || entry.displayOnly) continue;

    const handler = handlers[entry.id as ShortcutId] ?? entry.action;
    if (!handler) continue;

    commands.push({
      id: entry.id,
      label: i18n._(entry.label),
      description: palette.description && i18n._(palette.description),
      icon: palette.icon,
      shortcut: formatShortcutKeys(entry),
      section: palette.section,
      priority: palette.priority ?? 50,
      keywords: palette.keywords ? [...palette.keywords] : undefined,
      action: () => {
        handler();
      },
    });
  }

  return commands.sort((a, b) => a.priority - b.priority);
}

/**
 * Two entries owning the same key fire both handlers. Scopes that are never
 * active together are allowed to reuse a key; `global` is active alongside
 * everything, so it never can. Within a scope, a `composer` key and a key of
 * the list may share a key, since focus decides which one acts.
 */
export function findShortcutConflicts(
  entries: readonly ShortcutEntry[],
): ShortcutConflict[] {
  const owners = new Map<string, ShortcutKeyOwner[]>();

  for (const entry of entries) {
    // Never bound, so it cannot fire alongside another handler.
    if (entry.displayOnly) continue;
    for (const key of getShortcutBindings(entry)) {
      addOwner(owners, key, entry, false);
      // Reserve the sequence prefix: a plain `g` binding would swallow `g>a`.
      const [prefix] = key.split(SEQUENCE_SPLIT_KEY);
      if (prefix !== key) addOwner(owners, prefix, entry, true);
    }
  }

  const conflicts: ShortcutConflict[] = [];

  for (const [key, keyOwners] of owners) {
    const clashing = keyOwners.filter((owner) =>
      keyOwners.some(
        (other) =>
          other.id !== owner.id &&
          scopesOverlap(owner.scope, other.scope) &&
          surfacesOverlap(owner, other) &&
          activeTogether(owner, other) &&
          // Two sequences may share a prefix (`g>a` and `g>i`).
          !(owner.viaPrefix && other.viaPrefix) &&
          !sharesKey(owner, other),
      ),
    );
    if (clashing.length > 1) {
      conflicts.push({ key, ids: clashing.map((owner) => owner.id) });
    }
  }

  return conflicts;
}

export function assertNoShortcutConflicts(
  entries: readonly ShortcutEntry[],
): void {
  const conflicts = findShortcutConflicts(entries);
  if (conflicts.length === 0) return;
  throw new Error(`Conflicting shortcuts: ${describeConflicts(conflicts)}`);
}

/** Bindings stay inert while the user is typing, unless they're a ⌘ combo. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element?.tagName) return false;

  const tagName = element.tagName.toUpperCase();
  if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT") {
    return true;
  }
  if (element.isContentEditable) return true;
  if (element.getAttribute?.("role") === "textbox") return true;

  return !!element.closest?.(
    "[contenteditable]:not([contenteditable='false'])",
  );
}

/**
 * Tracks a pending sequence prefix (`g` of `g` then `i`). Sequences are
 * resolved here rather than by react-hotkeys-hook, whose sequence buffer is
 * shared by every hotkey in a hook: with `g>a` and `g>i` registered together
 * neither would ever fire. The caller can keep context with the prefix, such
 * as the keydown that started it; that is let go with the prefix, so an
 * expired one does not keep the event's DOM target alive.
 */
export function createSequencePrefixTracker<Context = never>(
  now: () => number = Date.now,
) {
  let prefix: string | null = null;
  let startedAt = 0;
  let context: Context | null = null;

  const clear = () => {
    prefix = null;
    context = null;
  };
  const expire = () => {
    if (prefix && now() - startedAt >= SEQUENCE_TIMEOUT_MS) clear();
  };

  return {
    start(key: string, startContext?: Context) {
      prefix = key;
      startedAt = now();
      context = startContext ?? null;
    },
    /**
     * The pending prefix and its context, read at one moment so the window
     * cannot close between the two.
     */
    pending(): { prefix: string; context: Context | null } | null {
      expire();
      return prefix === null ? null : { prefix, context };
    },
    clear,
  };
}

// A conflicting registry is a bug, not a runtime condition: fail loudly while
// developing, and report it rather than crash a production session.
if (process.env.NODE_ENV === "production") {
  const conflicts = findShortcutConflicts(SHORTCUTS);
  if (conflicts.length > 0) {
    logger.error("Conflicting shortcuts", {
      conflicts: describeConflicts(conflicts),
    });
  }
} else {
  assertNoShortcutConflicts(SHORTCUTS);
}

const KEY_SYMBOLS: Record<string, string> = {
  mod: "⌘",
  meta: "⌘",
  ctrl: "⌃",
  alt: "⌥",
  shift: "⇧",
  enter: "↵",
  escape: "Esc",
  tab: "Tab",
  backspace: "⌫",
  space: "Space",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
};

/** Overrides `KEY_SYMBOLS` where a word reads better than a symbol. */
const KEY_WORDS: Record<string, string> = {
  ctrl: "ctrl",
  alt: "option",
  shift: "shift",
  enter: "enter",
  escape: "esc",
  tab: "tab",
  backspace: "delete",
  space: "space",
};

function formatKey(key: string): string {
  return key
    .split(SEQUENCE_SPLIT_KEY)
    .map((step) =>
      step
        .split("+")
        .map((token) => formatKeyToken(token))
        .join(""),
    )
    .join(" ");
}

function formatKeyToken(token: string, spelledOut = false): string {
  if (token === "modorctrl") {
    const isMac =
      typeof window === "undefined" ||
      /Mac|iPhone|iPod|iPad/.test(window.navigator.userAgent);

    if (isMac) return "⌘";
    return spelledOut ? "Ctrl" : "Ctrl+";
  }

  return (
    (spelledOut ? KEY_WORDS[token] : undefined) ??
    KEY_SYMBOLS[token] ??
    token.toUpperCase()
  );
}

function layoutVariants(key: string): string[] {
  if (key.includes(SEQUENCE_SPLIT_KEY)) return [key];
  const tokens = key.split("+");
  const symbol = tokens.at(-1) ?? "";
  if (!LAYOUT_SYMBOL.test(symbol)) return [key];
  const modifiers = new Set(tokens.slice(0, -1));
  if (modifiers.has("shift") || modifiers.has("alt")) return [key];
  // A ⌘ or Ctrl shortcut only gains Shift; Option or AltGr on top of ⌘ is a
  // different command.
  if (modifiers.size > 0)
    return [key, [...modifiers, "shift", symbol].join("+")];
  return [
    key,
    `shift+${symbol}`,
    `alt+${symbol}`,
    `alt+shift+${symbol}`,
    `ctrl+alt+${symbol}`,
    `ctrl+alt+shift+${symbol}`,
  ];
}

/** A key's label, or null for a physical key that would not fire here. */
function formatPhysicalKeyToken(
  token: string,
  layoutMap: ReadonlyMap<string, string> | undefined,
  language: string | undefined,
): string | null {
  if (!PHYSICAL_KEY_NAMES.has(token)) return formatKeyToken(token);
  const code = PHYSICAL_KEY_CODES[token];
  const printed = layoutMap
    ? code && layoutMap.get(code)
    : PHYSICAL_KEY_LABELS_BY_LANGUAGE[
        (language ?? "").toLowerCase().split("-")[0]
      ]?.[token];
  // The same test as matchesTypedKey: an ASCII character there never fires.
  if (!printed || PRINTABLE_ASCII.test(printed)) return null;
  return printed.toUpperCase();
}

const PHYSICAL_KEY_CODES: Record<string, string> = {
  semicolon: "Semicolon",
  quote: "Quote",
  bracketleft: "BracketLeft",
  bracketright: "BracketRight",
  backslash: "Backslash",
  backquote: "Backquote",
  comma: "Comma",
  period: "Period",
  slash: "Slash",
  minus: "Minus",
  equal: "Equal",
};

function addOwner(
  owners: Map<string, ShortcutKeyOwner[]>,
  key: string,
  entry: ShortcutEntry,
  viaPrefix: boolean,
) {
  const existing = owners.get(key);
  if (viaPrefix && existing?.some((owner) => owner.id === entry.id)) return;

  const owner = {
    id: entry.id,
    scope: entry.scope,
    surface: entry.surface,
    viaPrefix,
    sharesKeyWith: entry.sharesKeyWith ?? [],
    whileTyping: Boolean(entry.allowWhileTyping || entry.inEditor),
    inEditor: Boolean(entry.inEditor),
  };
  if (existing) existing.push(owner);
  else owners.set(key, [owner]);
}

// Declared on either side, and only for the key itself, never a prefix.
function sharesKey(a: ShortcutKeyOwner, b: ShortcutKeyOwner): boolean {
  if (a.viaPrefix || b.viaPrefix) return false;
  return a.sharesKeyWith.includes(b.id) || b.sharesKeyWith.includes(a.id);
}

function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  return a === b || a === "global" || b === "global";
}

function surfacesOverlap(a: ShortcutKeyOwner, b: ShortcutKeyOwner): boolean {
  if (a.scope === "global" || b.scope === "global") return true;
  return a.surface === b.surface;
}

// Editor keys only fire with the caret in the message, where keys that stay
// inert while typing never run.
function activeTogether(a: ShortcutKeyOwner, b: ShortcutKeyOwner): boolean {
  if (a.inEditor) return b.whileTyping;
  if (b.inEditor) return a.whileTyping;
  return true;
}

function describeConflicts(conflicts: ShortcutConflict[]): string {
  return conflicts
    .map(({ key, ids }) => `${key} (${ids.join(", ")})`)
    .join("; ");
}
