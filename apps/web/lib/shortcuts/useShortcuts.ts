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
  isTypingTarget,
  SEQUENCE_SPLIT_KEY,
  type ShortcutEntry,
  type ShortcutHandlers,
  type ShortcutId,
  type ShortcutScope,
  SHORTCUTS,
} from "@/lib/shortcuts/registry";
import { trackMailAction } from "@/utils/analytics/mail-usage";

type HotkeysEvent = Parameters<HotkeyCallback>[1];

/** Tail key to the prefixes whose sequences it finishes, for one hook. */
type SequenceTails = Map<string, Set<string>>;

const HOTKEYS_DELIMITER = "|";

const SPLIT_CYCLE_IDS = ["nextSplit", "previousSplit"];

/** Marks the mail list and the split tabs, where Tab cycles splits. */
const SPLIT_CYCLE_ZONE = "[data-split-cycle-zone]";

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
 * and finish sequences whose prefix is pending (`a` after `g`).
 */
type ShortcutTarget = {
  entry?: ShortcutEntry;
  isPrefix?: boolean;
  sequenceEntries?: Map<string, ShortcutEntry>;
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
      if (
        pendingPrefix &&
        !sequenceEntry &&
        finishesMountedSequence(hotkeysEvent.hotkey, pendingPrefix)
      )
        return;
      // An abandoned prefix must not eat the next key: after `g`, a `j` still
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

  const preventDefault = useCallback(
    (event: KeyboardEvent, hotkeysEvent: HotkeysEvent) => {
      const target = resolveTarget(bucket, event, hotkeysEvent);
      if (!target) return false;
      const pendingPrefix = pendingPrefixFor(event);
      if (pendingPrefix && target.sequenceEntries?.has(pendingPrefix))
        return true;
      if (
        pendingPrefix &&
        finishesMountedSequence(hotkeysEvent.hotkey, pendingPrefix)
      )
        return false;
      return Boolean(target.entry);
    },
    [bucket],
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
    preventDefault,
  });
}

function activeShortcutIds(
  handlers: ShortcutHandlers,
  isDesktopApp: boolean,
): string[] {
  return SHORTCUTS.filter(
    (entry) =>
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

      for (const key of entry.keys) {
        const [prefix, tail] = key.split(SEQUENCE_SPLIT_KEY);
        if (tail === undefined) {
          targetFor(key).entry = entry;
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
  if (!modified && finishesMountedSequence(sequenceTailFor(event), prefix))
    return;
  clearPrefix();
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

// Hotkeys match modifiers exactly, so a symbol typed with shift (`!` on a US
// layout) is registered both ways, as the single-key `!` and `#` entries are.
function sequenceTailKeys(tail: string): string[] {
  return /^[a-z0-9]$/.test(tail) ? [tail] : [tail, `shift+${tail}`];
}

function runEntry(
  entry: ShortcutEntry,
  event: KeyboardEvent,
  hotkeysEvent: HotkeysEvent,
  handlersRef: RefObject<ShortcutHandlers>,
) {
  const handler = handlersRef.current[entry.id as ShortcutId] ?? entry.action;
  if (!handler) return;
  handler(event);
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
): ShortcutTarget | undefined {
  if (!bucket.allowWhileTyping && isTypingTarget(event.target)) return;
  const target = bucket.targets.get(hotkeysEvent.hotkey);
  if (
    target?.entry?.id === "commandPalette" &&
    event.target instanceof Element &&
    event.target.closest("[data-email-editor-root]")
  ) {
    return;
  }
  if (
    target?.entry &&
    ["backToList", "open", "search", ...SPLIT_CYCLE_IDS].includes(
      target.entry.id,
    ) &&
    event.target instanceof Element &&
    event.target.closest('[role="dialog"]')
  ) {
    return;
  }
  // Tab keeps moving focus between controls (composer, toolbar, sidebar);
  // it only cycles splits from the list, the tabs, or with nothing focused.
  if (
    target?.entry &&
    SPLIT_CYCLE_IDS.includes(target.entry.id) &&
    event.target instanceof Element &&
    event.target !== document.body &&
    !event.target.closest(SPLIT_CYCLE_ZONE)
  ) {
    return;
  }
  return target;
}
