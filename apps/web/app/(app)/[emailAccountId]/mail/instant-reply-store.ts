import { useSyncExternalStore } from "react";

// The Instant Reply suggestions shown under each open conversation, and which
// one Tab has highlighted. The conversation publishes them; the mail screen's
// keys (Tab, Enter, R, A, F, Escape) read and move the highlight.

export type InstantReplyState = {
  threadId: string;
  messageId: string;
  suggestions: string[];
  /** Null until Tab picks one. */
  highlighted: number | null;
};

const states = new Map<string, InstantReplyState>();
const listeners = new Set<() => void>();
let version = 0;

export function publishInstantReplies(
  threadId: string,
  messageId: string,
  suggestions: string[],
) {
  const current = states.get(threadId);
  if (
    current?.messageId === messageId &&
    current.suggestions.length === suggestions.length &&
    current.suggestions.every((text, index) => text === suggestions[index])
  )
    return;
  states.set(threadId, {
    threadId,
    messageId,
    suggestions,
    highlighted: null,
  });
  notify();
}

export function clearInstantReplies(threadId: string) {
  if (!states.delete(threadId)) return;
  notify();
}

export function getInstantReplies(
  threadId: string | null | undefined,
): InstantReplyState | null {
  if (!threadId) return null;
  const state = states.get(threadId);
  return state?.suggestions.length ? state : null;
}

/** Tab and Shift+Tab: the first press picks the first or the last one. */
export function cycleInstantReply(threadId: string, step: 1 | -1) {
  const state = getInstantReplies(threadId);
  if (!state) return null;
  const count = state.suggestions.length;
  const highlighted =
    state.highlighted === null
      ? step === 1
        ? 0
        : count - 1
      : (state.highlighted + step + count) % count;
  states.set(threadId, { ...state, highlighted });
  notify();
  return highlighted;
}

export function setInstantReplyHighlight(
  threadId: string,
  highlighted: number | null,
) {
  const state = getInstantReplies(threadId);
  if (!state || state.highlighted === highlighted) return;
  states.set(threadId, { ...state, highlighted });
  notify();
}

export function getHighlightedInstantReply(
  threadId: string | null | undefined,
): string | null {
  const state = getInstantReplies(threadId);
  if (!state || state.highlighted === null) return null;
  return state.suggestions[state.highlighted] ?? null;
}

export function useInstantReplies(threadId: string | null | undefined) {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  return getInstantReplies(threadId);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getVersion() {
  return version;
}

function notify() {
  version += 1;
  for (const listener of listeners) listener();
}
