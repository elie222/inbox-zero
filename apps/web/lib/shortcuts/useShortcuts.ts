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

type SequenceTracker = ReturnType<typeof createSequencePrefixTracker>;

const HOTKEYS_DELIMITER = "|";

const SPLIT_CYCLE_IDS = ["nextSplit", "previousSplit"];

/** Marks the mail list and the split tabs, where Tab cycles splits. */
const SPLIT_CYCLE_ZONE = "[data-split-cycle-zone]";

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

  const [sequence] = useState(createSequencePrefixTracker);

  const signature = activeShortcutIds(handlers, isDesktopApp).join(",");
  const buckets = useMemo(() => buildBuckets(signature), [signature]);

  useShortcutBucket(buckets[0], handlersRef, sequence);
  useShortcutBucket(buckets[1], handlersRef, sequence);
  useShortcutBucket(buckets[2], handlersRef, sequence);
  useShortcutBucket(buckets[3], handlersRef, sequence);
  useShortcutBucket(buckets[4], handlersRef, sequence);
  useShortcutBucket(buckets[5], handlersRef, sequence);
  useShortcutBucket(buckets[6], handlersRef, sequence);
  useShortcutBucket(buckets[7], handlersRef, sequence);
}

function useShortcutBucket(
  bucket: ShortcutBucket,
  handlersRef: RefObject<ShortcutHandlers>,
  sequence: SequenceTracker,
) {
  const onHotkey = useCallback<HotkeyCallback>(
    (event, hotkeysEvent) => {
      const target = resolveTarget(bucket, event, hotkeysEvent);
      if (!target) return;

      const pendingPrefix = sequence.pendingPrefix();
      const sequenceEntry = pendingPrefix
        ? target.sequenceEntries?.get(pendingPrefix)
        : undefined;
      // An abandoned prefix must not eat the next key: after `g`, a `j` still
      // moves.
      if (pendingPrefix) sequence.clear();
      if (sequenceEntry) {
        runEntry(sequenceEntry, event, hotkeysEvent, handlersRef);
        return;
      }
      if (target.isPrefix && !target.entry) {
        sequence.start(hotkeysEvent.hotkey);
        return;
      }
      if (target.entry)
        runEntry(target.entry, event, hotkeysEvent, handlersRef);
    },
    [bucket, handlersRef, sequence],
  );

  const preventDefault = useCallback(
    (event: KeyboardEvent, hotkeysEvent: HotkeysEvent) => {
      const target = resolveTarget(bucket, event, hotkeysEvent);
      if (!target) return false;
      const pendingPrefix = sequence.pendingPrefix();
      if (pendingPrefix && target.sequenceEntries?.has(pendingPrefix))
        return true;
      return Boolean(target.entry);
    },
    [bucket, sequence],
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
