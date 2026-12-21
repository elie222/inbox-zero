"use client";

import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type HotkeyCallback, useHotkeys } from "react-hotkeys-hook";
import {
  createSequencePrefixTracker,
  finishesRegistrySequence,
  isOnShortcutSurface,
  getShortcutBindings,
  isTypingTarget,
  matchesTypedKey,
  SEQUENCE_SPLIT_KEY,
  SHORTCUT_DECLINED,
  SHORTCUT_ZONE_SELECTORS,
  type ShortcutEntry,
  type ShortcutHandlers,
  type ShortcutId,
  type ShortcutScope,
  SHORTCUTS,
  sequenceTailKeys,
} from "@/lib/shortcuts/registry";
import { trackMailAction } from "@/utils/analytics/mail-usage";

type HotkeysEvent = Parameters<HotkeyCallback>[1];

/** Tail key to the prefixes whose sequences it finishes, for one hook. */
type SequenceTails = Map<string, Set<string>>;

const HOTKEYS_DELIMITER = "|";

const SPLIT_CYCLE_IDS = ["nextSplit", "previousSplit"];
// Act on the open conversation even from its inline reply, but not from a
// field in a dialog, such as the compose window, which is not about it.
const CONVERSATION_IDS_WHILE_TYPING = ["openLinksAndAttachments", "print"];

/** Tab in an open conversation: Instant Reply, then links and dates. */
const READER_CYCLE_IDS = [
  "nextInstantReply",
  "previousInstantReply",
  "nextLinkOrDate",
  "previousLinkOrDate",
];

/** Marks the mail list and the split tabs, where Tab cycles splits. */
const SPLIT_CYCLE_ZONE = "[data-split-cycle-zone]";

/** The open conversation, where Tab cycles suggestions, links and dates. */
const READER_ZONE = "[data-mail-reader]";

/**
 * A draft's form and the popovers it owns outside it; ⌘J there is the
 * composer's Write with AI.
 */
const COMPOSE_FORM = "[data-compose-form], [data-compose-shortcut-owner]";

/** The message editor, which handles its own formatting keys. */
const MESSAGE_EDITOR = "[data-email-editor-root]";

/** Controls inside the conversation keep Tab for moving focus. */
const FOCUS_CONTROLS =
  "a[href], button, input, select, textarea, summary, [role='button'], [role='menuitem'], [role='tab'], [contenteditable]:not([contenteditable='false'])";

const DIALOG_GUARDED_IDS = [
  "backToList",
  "open",
  "search",
  ...SPLIT_CYCLE_IDS,
  ...READER_CYCLE_IDS,
];

// Several components on one screen call useShortcuts, and a sequence one of
// them registers (`g` then `h`) can end on a key another binds alone (`h`).
// The pending prefix and every mounted hook's sequence tails are therefore
// shared, so the hook that does not own the sequence stays out of the way.
const sharedSequence = createSequencePrefixTracker<{
  // The keydown that started the pending prefix. Every hook sees that same
  // event, and a later hook must not read the prefix it just set as pending:
  // the first `g` would otherwise finish `g` then `g` in another hook.
  event: KeyboardEvent;
  // The hooks that could finish the pending prefix when it started.
  owners: object[];
}>();
const mountedSequenceTails = new Map<object, SequenceTails>();

function pendingPrefixFor(event: KeyboardEvent) {
  const pending = sharedSequence.pending();
  if (!pending || pending.context?.event === event) return null;
  return pending.prefix;
}

function startPrefix(prefix: string, event: KeyboardEvent) {
  sharedSequence.start(prefix, {
    event,
    owners: [...mountedSequenceTails]
      .filter(([, tails]) =>
        [...tails.values()].some((prefixes) => prefixes.has(prefix)),
      )
      .map(([hookKey]) => hookKey),
  });
}

function clearPrefix() {
  sharedSequence.clear();
}

// Runs after the commit, so a hook that re-registers (same key) still owns
// the prefix, while a screen that replaced the owners does not inherit it.
function dropOrphanedPrefix() {
  const pending = sharedSequence.pending();
  if (!pending) return;
  const owners = pending.context?.owners ?? [];
  if (owners.some((hookKey) => mountedSequenceTails.has(hookKey))) return;
  clearPrefix();
}

/**
 * What one registered key can do: run its own entry, start a sequence (`g`),
 * and finish sequences whose prefix is pending (`a` after `g`). Entries that
 * share a key are kept in registry order; the first whose focus guard passes
 * runs.
 */
type ShortcutTarget = {
  entries?: ShortcutEntry[];
  isPrefix?: boolean;
  sequenceEntries?: Map<string, ShortcutEntry>;
};

type ResolvedTarget = Omit<ShortcutTarget, "entries"> & {
  entry?: ShortcutEntry;
};

type ShortcutBucket = {
  scope: ShortcutScope;
  allowWhileTyping: boolean;
  capture: boolean;
  /** Kept as entries so the comma key is distinct from the list delimiter. */
  keys: string[];
  targets: Map<string, ShortcutTarget>;
};

// react-hotkeys-hook takes scope and typing behaviour per hook, so bindings are
// registered as one hook per combination rather than one hook per shortcut.
const BUCKET_SPECS = [
  { scope: "global", allowWhileTyping: false, capture: false },
  { scope: "global", allowWhileTyping: false, capture: true },
  { scope: "global", allowWhileTyping: true, capture: false },
  { scope: "global", allowWhileTyping: true, capture: true },
  { scope: "mail", allowWhileTyping: false, capture: false },
  { scope: "mail", allowWhileTyping: false, capture: true },
  { scope: "mail", allowWhileTyping: true, capture: false },
  { scope: "mail", allowWhileTyping: true, capture: true },
  // The focus scopes only use these combinations so far.
  { scope: "calendar", allowWhileTyping: false, capture: false },
  { scope: "compose", allowWhileTyping: true, capture: true },
] as const satisfies readonly {
  scope: ShortcutScope;
  allowWhileTyping: boolean;
  capture: boolean;
}[];

/**
 * Binds the registry entries the caller supplies a handler for. Entries without
 * a handler and desktop-only entries outside Electron keep their browser default.
 */
export function useShortcuts(
  handlers: ShortcutHandlers,
  { isDesktopApp = false }: { isDesktopApp?: boolean } = {},
): void {
  const handlersRef = useRef(handlers);
  useLayoutEffect(() => {
    // Suspended renders must not replace the visible screen's handlers.
    handlersRef.current = handlers;
  }, [handlers]);

  const [hookKey] = useState(() => ({}));

  const signature = activeShortcutIds(handlers, isDesktopApp).join(",");
  const buckets = useMemo(() => buildBuckets(signature), [signature]);

  useLayoutEffect(() => {
    mountedSequenceTails.set(hookKey, sequenceTailsOf(buckets));
    // One listener for every hook (the same function is added once).
    document.addEventListener("keydown", cancelAbandonedPrefix, true);
    return () => {
      mountedSequenceTails.delete(hookKey);
      // A prefix whose hooks are gone would make the next screen read `g`
      // then a key as a sequence it never started.
      queueMicrotask(dropOrphanedPrefix);
      if (mountedSequenceTails.size === 0)
        document.removeEventListener("keydown", cancelAbandonedPrefix, true);
    };
  }, [hookKey, buckets]);

  useShortcutBucket(buckets[0], handlersRef);
  useShortcutBucket(buckets[1], handlersRef);
  useShortcutBucket(buckets[2], handlersRef);
  useShortcutBucket(buckets[3], handlersRef);
  useShortcutBucket(buckets[4], handlersRef);
  useShortcutBucket(buckets[5], handlersRef);
  useShortcutBucket(buckets[6], handlersRef);
  useShortcutBucket(buckets[7], handlersRef);
  useShortcutBucket(buckets[8], handlersRef);
  useShortcutBucket(buckets[9], handlersRef);
}

function useShortcutBucket(
  bucket: ShortcutBucket,
  handlersRef: RefObject<ShortcutHandlers>,
) {
  const onHotkey = useCallback<HotkeyCallback>(
    (event, hotkeysEvent) => {
      const target = resolveTarget(bucket, event, hotkeysEvent);
      if (!target) return;

      const pendingPrefix = pendingPrefixFor(event);
      const sequenceEntry = pendingPrefix
        ? target.sequenceEntries?.get(pendingPrefix)
        : undefined;
      if (pendingPrefix && !sequenceEntry) {
        // Another mounted hook finishes this sequence.
        if (finishesMountedSequence(hotkeysEvent.hotkey, pendingPrefix)) return;
        // A sequence this screen leaves unbound (G then # in All accounts)
        // still never runs the key's single-key action (Trash).
        if (finishesRegistrySequence(hotkeysEvent.hotkey, pendingPrefix)) {
          clearPrefix();
          event.preventDefault();
          return;
        }
      }
      // An abandoned prefix must not eat the next key: after `g`, a `k` still
      // moves.
      if (pendingPrefix) clearPrefix();
      if (sequenceEntry) {
        runEntry(sequenceEntry, event, hotkeysEvent, handlersRef);
        return;
      }
      if (target.isPrefix && !target.entry) {
        startPrefix(hotkeysEvent.hotkey, event);
        return;
      }
      if (target.entry)
        runEntry(target.entry, event, hotkeysEvent, handlersRef);
    },
    [bucket, handlersRef],
  );

  useHotkeys(bucket.keys, onHotkey, {
    enabled: bucket.keys.length > 0,
    scopes: [bucket.scope],
    // Hotkeys are matched on the typed character so they survive keyboard
    // layouts that move `#` or `?`.
    useKey: true,
    enableOnFormTags: bucket.allowWhileTyping,
    enableOnContentEditable: bucket.allowWhileTyping,
    delimiter: HOTKEYS_DELIMITER,
    eventListenerOptions: bucket.capture ? { capture: true } : undefined,
    ignoreEventWhen: (event: KeyboardEvent) => event.defaultPrevented,
    // runEntry prevents the default once a handler has taken the press. The
    // library would prevent it before the handler runs, so a hook whose
    // handler declines (a composer key pressed in another draft) would still
    // hide the press from the next hook that binds the key.
    preventDefault: false,
  });
}

function activeShortcutIds(
  handlers: ShortcutHandlers,
  isDesktopApp: boolean,
): string[] {
  return SHORTCUTS.filter(
    (entry) =>
      !entry.inEditor &&
      !entry.displayOnly &&
      (!entry.desktopOnly || isDesktopApp) &&
      (handlers[entry.id as ShortcutId] ?? entry.action),
  ).map((entry) => entry.id);
}

function buildBuckets(signature: string): ShortcutBucket[] {
  const activeIds = new Set(signature ? signature.split(",") : []);

  return BUCKET_SPECS.map((spec) => {
    const targets = new Map<string, ShortcutTarget>();
    const targetFor = (key: string) => {
      let target = targets.get(key);
      if (!target) {
        target = {};
        targets.set(key, target);
      }
      return target;
    };

    for (const entry of SHORTCUTS) {
      if (!activeIds.has(entry.id)) continue;
      if (entry.scope !== spec.scope) continue;
      if (!!entry.allowWhileTyping !== spec.allowWhileTyping) continue;
      if (!!entry.capture !== spec.capture) continue;

      for (const key of getShortcutBindings(entry)) {
        const [prefix, tail] = key.split(SEQUENCE_SPLIT_KEY);
        if (tail === undefined) {
          const target = targetFor(key);
          target.entries ??= [];
          target.entries.push(entry);
          continue;
        }
        targetFor(prefix).isPrefix = true;
        for (const tailKey of sequenceTailKeys(tail)) {
          const target = targetFor(tailKey);
          target.sequenceEntries ??= new Map();
          target.sequenceEntries.set(prefix, entry);
        }
      }
    }

    return {
      scope: spec.scope,
      allowWhileTyping: spec.allowWhileTyping,
      capture: spec.capture,
      keys: [...targets.keys()],
      targets,
    };
  });
}

function sequenceTailsOf(buckets: ShortcutBucket[]): SequenceTails {
  const tails: SequenceTails = new Map();
  for (const bucket of buckets)
    for (const [key, target] of bucket.targets)
      for (const prefix of target.sequenceEntries?.keys() ?? []) {
        const prefixes = tails.get(key) ?? new Set<string>();
        prefixes.add(prefix);
        tails.set(key, prefixes);
      }
  return tails;
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"]);

// A key no shortcut binds never reaches a hook, so it would leave `g` pending
// and let a later `a` still run `g` then `a`. Any key that does not finish a
// sequence drops the prefix before the hooks see it.
function cancelAbandonedPrefix(event: KeyboardEvent) {
  const prefix = pendingPrefixFor(event);
  if (!prefix || MODIFIER_KEYS.has(event.key)) return;
  const modified = event.metaKey || event.ctrlKey || event.altKey;
  const tail = sequenceTailFor(event);
  if (!modified && finishesMountedSequence(tail, prefix)) return;
  clearPrefix();
  // The tail of a sequence this screen leaves unbound (G then # in All
  // accounts) must not fall through to its single-key action (Trash).
  if (!modified && finishesRegistrySequence(tail, prefix))
    event.preventDefault();
}

// Hotkeys match Shift exactly, so Shift+G is not `g`: only a tail registered
// with shift (`shift+!`) keeps the prefix for a shifted key.
function sequenceTailFor(event: KeyboardEvent) {
  const key = event.key.toLowerCase();
  return event.shiftKey ? `shift+${key}` : key;
}

function finishesMountedSequence(key: string, prefix: string) {
  for (const tails of mountedSequenceTails.values())
    if (tails.get(key)?.has(prefix)) return true;
  return false;
}

function runEntry(
  entry: ShortcutEntry,
  event: KeyboardEvent,
  hotkeysEvent: HotkeysEvent,
  handlersRef: RefObject<ShortcutHandlers>,
) {
  const handler = handlersRef.current[entry.id as ShortcutId] ?? entry.action;
  if (!handler) return;
  if (handler(event) === SHORTCUT_DECLINED) return;
  event.preventDefault();
  trackMailAction({
    action: entry.id,
    source: "shortcut",
    shortcut: hotkeysEvent.hotkey,
  });
}

function resolveTarget(
  bucket: ShortcutBucket,
  event: KeyboardEvent,
  hotkeysEvent: HotkeysEvent,
): ResolvedTarget | undefined {
  if (!bucket.allowWhileTyping && isTypingTarget(event.target)) return;
  if (!matchesTypedKey(event, hotkeysEvent.hotkey)) return;
  if (!isInShortcutZone(bucket.scope, event.target)) return;
  const target = bucket.targets.get(hotkeysEvent.hotkey);
  if (!target) return;
  const { entries, ...rest } = target;
  if (!entries?.length) return rest;
  const entry = entries.find((candidate) =>
    entryAppliesTo(candidate, event.target, event),
  );
  if (entry) return { ...rest, entry };
  return rest.isPrefix || rest.sequenceEntries ? rest : undefined;
}

export function entryAppliesTo(
  entry: ShortcutEntry,
  target: EventTarget | null,
  event?: Pick<KeyboardEvent, "code">,
): boolean {
  // A composer key pressed outside the composer leaves the press to the
  // list, which may bind the same key.
  if (!isOnShortcutSurface(entry, target)) return false;
  if (!(target instanceof Element)) return true;
  if (
    entry.id === "commandPalette" &&
    target.closest("[data-email-editor-root]")
  )
    return false;
  // ⌘O in the message editor is the composer's text colour, which the editor
  // handles itself; open links & attachments stands down there.
  if (entry.id === "openLinksAndAttachments" && target.closest(MESSAGE_EDITOR))
    return false;
  // A German ⌘/ is ⌘⇧7, the editor's numbered list (Superhuman's key, which
  // the editor matches by position). In the message the list wins; ⌘/ still
  // pops out from the draft's other fields.
  if (
    entry.id === "popOutDraftAndSearch" &&
    event?.code === "Digit7" &&
    target.closest(MESSAGE_EDITOR)
  )
    return false;
  // ⌘J inside a draft belongs to the composer. Declining here keeps the
  // event's default unprevented, so the composer's own hook still runs.
  if (entry.id === "writeWithAiReply" && target.closest(COMPOSE_FORM))
    return false;
  if (
    CONVERSATION_IDS_WHILE_TYPING.includes(entry.id) &&
    isTypingTarget(target) &&
    target.closest('[role="dialog"]')
  )
    return false;
  if (
    DIALOG_GUARDED_IDS.includes(entry.id) &&
    target.closest('[role="dialog"]')
  )
    return false;
  const onBody = target === target.ownerDocument.body;
  // Tab keeps moving focus between controls (composer, toolbar, sidebar);
  // it only cycles splits from the list or the tabs, or with nothing focused
  // while no conversation is open. With one open, nothing focused means the
  // conversation, so Tab goes to its suggestions or links and dates.
  if (SPLIT_CYCLE_IDS.includes(entry.id))
    return (
      Boolean(target.closest(SPLIT_CYCLE_ZONE)) ||
      (onBody && !target.ownerDocument.querySelector(READER_ZONE))
    );
  // In the conversation it cycles from the messages (their frames forward
  // keys to the iframe element), the reader itself, or with nothing focused,
  // and leaves the reader's buttons and links to the browser.
  if (READER_CYCLE_IDS.includes(entry.id))
    return (
      onBody ||
      (Boolean(target.closest(READER_ZONE)) && !target.closest(FOCUS_CONTROLS))
    );
  return true;
}

const CALENDAR_ZONE = SHORTCUT_ZONE_SELECTORS.calendar ?? "";

/**
 * Focus scopes fire only inside their zone, and mail keys stand down inside
 * the calendar so N, P and T move the calendar there.
 */
function isInShortcutZone(scope: ShortcutScope, target: EventTarget | null) {
  const element = target instanceof Element ? target : null;
  const zone = SHORTCUT_ZONE_SELECTORS[scope];
  if (zone) return Boolean(element?.closest(zone));
  if (scope === "mail") return !element?.closest(CALENDAR_ZONE);
  return true;
}
