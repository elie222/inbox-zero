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
 */
export type ShortcutScope = "global" | "mail";

/** Every surface that binds mail keys also needs the global ones. */
export const MAIL_SHORTCUT_SCOPES: readonly ShortcutScope[] = [
  "global",
  "mail",
];

/** Display order of the `?` help dialog sections. */
export const SHORTCUT_GROUPS = [
  "Navigation",
  "Conversations",
  "Messages",
  "Labels",
  "Filters",
  "Compose",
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
  Actions: msg`Actions`,
};

/** `g` then `a`: the second key has to land inside this window. */
export const SEQUENCE_TIMEOUT_MS = 900;

/** react-hotkeys-hook's sequence separator: `g>a` is "press g, then a". */
export const SEQUENCE_SPLIT_KEY = ">";

export type ShortcutHandler = (event?: KeyboardEvent) => void;

export type ShortcutHandlers = Partial<Record<ShortcutId, ShortcutHandler>>;

type ShortcutPalette = {
  section: CommandSection;
  description?: MessageDescriptor;
  keywords?: readonly string[];
  priority?: number;
  icon?: LucideIcon;
};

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
  /** Fires even while typing. Only for modifier combos and Escape. */
  allowWhileTyping?: boolean;
  /** Only available in the Electron shell, never in a browser tab. */
  desktopOnly?: boolean;
  /** Handles the key before rich text editors can consume it. */
  capture?: boolean;
  /** Present means the entry shows in ⌘K once a handler is registered. */
  palette?: ShortcutPalette;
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
  },
  {
    id: "previousSplit",
    keys: ["shift+tab"],
    scope: "mail",
    group: "Navigation",
    label: msg`Previous split`,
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
    id: "goToSnippets",
    keys: ["g>;"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Snippets`,
  },
  {
    id: "goToSpam",
    keys: ["g>!"],
    scope: "mail",
    group: "Navigation",
    label: msg`Go to Spam`,
  },
  {
    id: "goToTrash",
    keys: ["g>#"],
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
    display: ["#"],
    scope: "mail",
    group: "Conversations",
    label: msg`Trash`,
  },
  {
    // `!` sits behind shift on US layouts and in front of it on others.
    id: "markSpam",
    keys: ["shift+!", "!"],
    display: ["!"],
    scope: "mail",
    group: "Conversations",
    label: msg`Mark spam`,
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
    id: "selectAll",
    keys: ["mod+a"],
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
    id: "previousMessage",
    keys: ["shift+n"],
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
    scope: "mail",
    group: "Labels",
    label: msg`Remove label, next`,
  },
  {
    id: "removeLabelPrevious",
    keys: ["]"],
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
    id: "toggleAssistant",
    keys: ["mod+j"],
    scope: "mail",
    group: "Actions",
    label: msg`Assistant`,
    allowWhileTyping: true,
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
    id: "send",
    keys: ["mod+enter"],
    scope: "mail",
    group: "Compose",
    label: msg`Send`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "sendAndMarkDone",
    keys: ["mod+shift+enter"],
    scope: "mail",
    group: "Compose",
    label: msg`Send and mark done`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "sendLater",
    keys: ["mod+shift+l"],
    scope: "mail",
    group: "Compose",
    label: msg`Send later`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "remindMe",
    keys: ["mod+shift+h"],
    scope: "mail",
    group: "Compose",
    label: msg`Remind me`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "attachFiles",
    keys: ["mod+shift+a", "mod+shift+u"],
    display: ["mod+shift+a"],
    scope: "mail",
    group: "Compose",
    label: msg`Attach`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "focusTo",
    keys: ["mod+shift+o"],
    scope: "mail",
    group: "Compose",
    label: msg`To`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "focusCc",
    keys: ["mod+shift+c"],
    scope: "mail",
    group: "Compose",
    label: msg`Cc`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "focusBcc",
    keys: ["mod+shift+b"],
    scope: "mail",
    group: "Compose",
    label: msg`Bcc`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "focusFrom",
    keys: ["mod+shift+f"],
    scope: "mail",
    group: "Compose",
    label: msg`From`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "focusSubject",
    keys: ["mod+shift+s"],
    scope: "mail",
    group: "Compose",
    label: msg`Edit subject`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "focusBody",
    keys: ["mod+shift+m"],
    scope: "mail",
    group: "Compose",
    label: msg`Edit message`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "moveToBcc",
    keys: ["mod+shift+i"],
    scope: "mail",
    group: "Compose",
    label: msg`Move contacts to Bcc`,
    allowWhileTyping: true,
    capture: true,
  },
  {
    id: "insertSnippet",
    keys: ["mod+;"],
    scope: "mail",
    group: "Compose",
    label: msg`Use snippet`,
    allowWhileTyping: true,
    capture: true,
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
  },
  {
    id: "discardDraft",
    keys: ["mod+shift+,", "mod+shift+<"],
    display: ["mod+shift+,"],
    scope: "mail",
    group: "Compose",
    label: msg`Discard draft`,
    allowWhileTyping: true,
    capture: true,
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
  viaPrefix: boolean;
};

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

/** Feeds ⌘K: an entry appears once its handler is registered. */
export function buildShortcutPaletteCommands(
  handlers: ShortcutHandlers,
  i18n: I18n,
): Command[] {
  const commands: (Command & { priority: number })[] = [];

  for (const entry of SHORTCUTS) {
    const palette = entry.palette;
    if (!palette) continue;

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
      action: () => handler(),
    });
  }

  return commands.sort((a, b) => a.priority - b.priority);
}

/**
 * Two entries owning the same key fire both handlers. Scopes that are never
 * active together are allowed to reuse a key; `global` is active alongside
 * everything, so it never can.
 */
export function findShortcutConflicts(
  entries: readonly ShortcutEntry[],
): ShortcutConflict[] {
  const owners = new Map<string, ShortcutKeyOwner[]>();

  for (const entry of entries) {
    for (const key of entry.keys) {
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
          // Two sequences may share a prefix (`g>a` and `g>i`).
          !(owner.viaPrefix && other.viaPrefix),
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

function addOwner(
  owners: Map<string, ShortcutKeyOwner[]>,
  key: string,
  entry: ShortcutEntry,
  viaPrefix: boolean,
) {
  const existing = owners.get(key);
  if (viaPrefix && existing?.some((owner) => owner.id === entry.id)) return;

  const owner = { id: entry.id, scope: entry.scope, viaPrefix };
  if (existing) existing.push(owner);
  else owners.set(key, [owner]);
}

function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  return a === b || a === "global" || b === "global";
}

function describeConflicts(conflicts: ShortcutConflict[]): string {
  return conflicts
    .map(({ key, ids }) => `${key} (${ids.join(", ")})`)
    .join("; ");
}
