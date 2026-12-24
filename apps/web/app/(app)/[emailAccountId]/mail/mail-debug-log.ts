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
let globalAttached = false;

export function recordMailStateTransition(
  type: MailStateTransitionType,
  details?: Record<string, unknown>,
): void {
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

function attachDebugGlobal(): void {
  if (globalAttached || typeof window === "undefined") return;
  globalAttached = true;
  window.__inboxZeroMailDebug = {
    getEvents: getMailStateTransitions,
    clear: clearMailStateTransitions,
    dump: () => JSON.stringify(getMailStateTransitions(), null, 2),
  };
}
