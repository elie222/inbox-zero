import { useSyncExternalStore } from "react";

// Work for the next reply composer of a thread, asked for before it exists:
// an Instant Reply suggestion to start from, or opening Write with AI (⌘J on
// an open conversation). The composer that opens, or is already open, for the
// thread takes the request once.

export type ComposerRequest = {
  /** Text to start the reply with. */
  text?: string;
  /** Open the Write with AI box. */
  writeWithAi?: boolean;
};

type StoredRequest = ComposerRequest & { createdAt: number };

/** A composer that never opened must not pick the request up much later. */
export const COMPOSER_REQUEST_TTL_MS = 30_000;

const requests = new Map<string, StoredRequest>();
const listeners = new Set<() => void>();
let version = 0;

export function requestComposer(
  threadId: string,
  request: ComposerRequest,
  now = Date.now(),
) {
  requests.set(threadId, { ...request, createdAt: now });
  notify();
}

export function takeComposerRequest(
  threadId: string,
  now = Date.now(),
): ComposerRequest | null {
  const request = requests.get(threadId);
  if (!request) return null;
  requests.delete(threadId);
  notify();
  if (now - request.createdAt > COMPOSER_REQUEST_TTL_MS) return null;
  const { createdAt: _createdAt, ...rest } = request;
  return rest;
}

export function hasComposerRequest(threadId: string | undefined) {
  return Boolean(threadId && requests.has(threadId));
}

/** Re-renders when a request for the thread arrives. */
export function useHasComposerRequest(threadId: string | undefined) {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  return hasComposerRequest(threadId);
}

export function clearComposerRequests() {
  requests.clear();
  notify();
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
