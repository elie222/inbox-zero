export type MailStateTransitionType =
  | "optimistic_archive:hide"
  | "optimistic_archive:settled"
  | "optimistic_archive:error"
  | "selection:list_changed"
  | "reader:open_thread"
  | "reader:advance_past"
  | "reader:rollback"
  | "reader:restore_undo";

export type MailStateTransitionEvent = {
  seq: number;
  at: number;
  type: MailStateTransitionType;
  details?: Record<string, unknown>;
};

export const MAX_MAIL_DEBUG_EVENTS = 500;

export const MAIL_DEBUG_STORAGE_KEY = "inbox-zero:mail-debug";

type MailDebugGlobal = {
  getEvents: () => MailStateTransitionEvent[];
  clear: () => void;
  dump: () => string;
};

declare global {
  interface Window {
    __inboxZeroMailDebug?: MailDebugGlobal;
  }
}

const buffer: Array<MailStateTransitionEvent | undefined> = new Array(
  MAX_MAIL_DEBUG_EVENTS,
);
let writeIndex = 0;
let count = 0;
let nextSeq = 0;

export function recordMailStateTransition(
  type: MailStateTransitionType,
  details?: Record<string, unknown>,
): void {
  if (!isMailDebugEnabled()) return;
  attachDebugGlobal();
  const event: MailStateTransitionEvent = {
    seq: ++nextSeq,
    at: Date.now(),
    type,
    ...(details ? { details } : {}),
  };
  buffer[writeIndex] = event;
  writeIndex = (writeIndex + 1) % MAX_MAIL_DEBUG_EVENTS;
  if (count < MAX_MAIL_DEBUG_EVENTS) count += 1;
}

export function getMailStateTransitions(): MailStateTransitionEvent[] {
  if (count === 0) return [];
  const start =
    count < MAX_MAIL_DEBUG_EVENTS ? 0 : writeIndex % MAX_MAIL_DEBUG_EVENTS;
  const events: MailStateTransitionEvent[] = [];
  for (let i = 0; i < count; i++) {
    const entry = buffer[(start + i) % MAX_MAIL_DEBUG_EVENTS];
    if (entry) events.push(entry);
  }
  return events;
}

export function clearMailStateTransitions(): void {
  buffer.fill(undefined);
  writeIndex = 0;
  count = 0;
}

function isMailDebugEnabled(): boolean {
  if (process.env.NODE_ENV !== "production") return true;
  if (typeof window === "undefined") return false;
  if ((window as { inboxZeroDesktop?: unknown }).inboxZeroDesktop) {
    return true;
  }
  try {
    return window.localStorage?.getItem(MAIL_DEBUG_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function attachDebugGlobal(): void {
  if (
    typeof window === "undefined" ||
    window.__inboxZeroMailDebug?.getEvents === getMailStateTransitions
  ) {
    return;
  }
  window.__inboxZeroMailDebug = {
    getEvents: getMailStateTransitions,
    clear: clearMailStateTransitions,
    dump: () => JSON.stringify(getMailStateTransitions(), null, 2),
  };
}
