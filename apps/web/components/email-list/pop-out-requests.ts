import { useEffect, useRef, useSyncExternalStore } from "react";
import type { ReplyDraftMode } from "@/utils/mail-engine/reply-drafts";

// Superhuman's pop-out keys (Shift+R, Shift+Enter, Shift+F) start a reply or
// forward in its own window. The mail screen owns the keys but not the
// composer, so it leaves a request here: the composer that opens for that
// message picks it up once its editor is ready and pops itself out, saving the
// draft first exactly as Cmd+Shift+P does. Every plain reply, forward or
// return of a popped-out reply clears the request, so only the key that filed
// it can be answered by a pop-out.

/**
 * A composer that has not seen the request by then is not the one the key
 * opened. One that saw it in time keeps it until its editor is ready.
 */
export const POP_OUT_REQUEST_TTL_MS = 2000;

type PopOutRequest = {
  id: number;
  messageId: string;
  mode: ReplyDraftMode;
  requestedAtMs: number;
};

let pending: PopOutRequest | null = null;
let nextId = 1;
const listeners = new Set<() => void>();

function setPending(next: PopOutRequest | null) {
  pending = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Asks the composer about to open on `messageId` to pop out. */
export function requestComposerPopOut(
  messageId: string,
  mode: ReplyDraftMode,
  now = Date.now(),
): number {
  const id = nextId++;
  setPending({ id, messageId, mode, requestedAtMs: now });
  return id;
}

/** The pending request meant for this composer, if it is still fresh. */
export function getComposerPopOutRequest(
  messageId: string,
  mode: ReplyDraftMode,
  now = Date.now(),
): number | undefined {
  if (
    !pending ||
    pending.messageId !== messageId ||
    pending.mode !== mode ||
    now - pending.requestedAtMs > POP_OUT_REQUEST_TTL_MS
  )
    return;
  return pending.id;
}

/** True once, for the composer that gets to act on the request. */
export function claimComposerPopOut(id: number): boolean {
  if (pending?.id !== id) return false;
  setPending(null);
  return true;
}

export function clearComposerPopOutRequest() {
  if (pending) setPending(null);
}

export function useComposerPopOutRequest(
  messageId: string,
  mode: ReplyDraftMode,
): number | undefined {
  const request = useSyncExternalStore(
    subscribe,
    () => pending,
    () => null,
  );
  const seenRef = useRef<number | undefined>(undefined);
  if (!request) {
    seenRef.current = undefined;
    return;
  }
  if (
    request.id === seenRef.current &&
    request.messageId === messageId &&
    request.mode === mode
  )
    return request.id;
  seenRef.current = getComposerPopOutRequest(messageId, mode);
  return seenRef.current;
}

/**
 * Runs `popOut` once the editor is ready if a pop-out request names this
 * composer, and claims the request so no other composer acts on it.
 */
export function usePopOutOnRequest({
  requestId,
  ready,
  popOut,
}: {
  requestId: number | undefined;
  ready: boolean;
  popOut: (() => void) | undefined;
}) {
  const popOutRef = useRef(popOut);
  popOutRef.current = popOut;
  useEffect(() => {
    if (requestId === undefined || !ready || !popOutRef.current) return;
    if (claimComposerPopOut(requestId)) popOutRef.current();
  }, [requestId, ready]);
}

// The mail screen owns `/` and the search field; a composer asks for it here.

/**
 * Superhuman's Cmd+/: an inline draft is saved and moved to its own window
 * (without taking the keyboard), then search takes the focus. A draft that
 * fails to save stays where it is. In the compose window it only searches.
 */
export async function popOutDraftAndSearch({
  isSubmitting,
  flushDraft,
  onPopOut,
  focusSearch = dispatchMailSearchFocus,
}: {
  isSubmitting: boolean;
  flushDraft: () => Promise<boolean>;
  onPopOut: ((options: { focus: boolean }) => void) | undefined;
  focusSearch?: () => void;
}): Promise<boolean> {
  if (isSubmitting) return false;
  if (onPopOut) {
    if (!(await flushDraft())) return false;
    onPopOut({ focus: false });
  }
  focusSearch();
  return true;
}

const FOCUS_SEARCH_EVENT = "inboxzero:focus-mail-search";

export function dispatchMailSearchFocus() {
  window.dispatchEvent(new Event(FOCUS_SEARCH_EVENT));
}

export function useMailSearchFocusRequests(onFocusSearch: () => void) {
  const onFocusSearchRef = useRef(onFocusSearch);
  onFocusSearchRef.current = onFocusSearch;
  useEffect(() => {
    const listener = () => onFocusSearchRef.current();
    window.addEventListener(FOCUS_SEARCH_EVENT, listener);
    return () => window.removeEventListener(FOCUS_SEARCH_EVENT, listener);
  }, []);
}
