import type { MailIpcSnapshotEvent } from "@inboxzero/mail-core/protocol/mail-ipc-client";
export type DesktopAuthProvider = "apple" | "google" | "microsoft";

export const DESKTOP_WEB_UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export type InboxZeroDesktopApi = {
  /** Tells the shell this page hydrated; without it the shell reloads the page. */
  signalReady?: () => void;
  setUnreadCount?: (count: number) => void;
  openWindow?: (path: string) => Promise<void>;
  /**
   * False delegates navigation to the renderer. True means the shell is loading
   * the inbox. "current" leaves the existing view in place, and "reused" shows
   * an already-loaded view.
   */
  switchInbox?: (path: string) => Promise<boolean | "current" | "reused">;
  signalInboxReady?: (accountId: string) => void;
  beginAccountReorder?: () => Promise<boolean> | null;
  onAccountOrderRead?: (listener: (readId: number) => void) => () => void;
  onAccountOrder?: (
    listener: (
      confirmation:
        | { ids: string[]; readId: number; retryLocally: boolean }
        | { ids: null; retryLocally: true },
    ) => void,
  ) => () => void;
  /** Loads these inboxes in the background so switching to one is instant. */
  warmInboxes?: (paths: string[]) => void;
  /** Asks a reused inbox to show another view of itself, given as a search. */
  onApplyInboxView?: (listener: (search: string) => void) => () => void;
  /**
   * This page's inbox was brought to the front; `requestedAt` is epoch ms and
   * `fromAccountId` is the account inbox that was on screen before it.
   */
  onInboxShown?: (
    listener: (shown: {
      requestedAt?: number;
      warm?: boolean;
      fromAccountId?: string;
    }) => void,
  ) => () => void;
  onResetCombinedInbox?: (
    listener: (splitId: string | null) => void,
  ) => () => void;
  startAuth: (
    provider: DesktopAuthProvider,
    options?: { callbackPath?: string },
  ) => Promise<void>;
  supportsNoMatchingMessage?: boolean;
  mailEngine?: (payload: unknown) => Promise<unknown>;
  mailEngineSubscribe?: (input: unknown) => Promise<unknown>;
  mailEngineUnsubscribe?: (subscriptionId: string) => Promise<unknown>;
  onMailEngineSnapshot?: (
    listener: (event: MailIpcSnapshotEvent) => void,
  ) => () => void;
  onOpenSettings?: (listener: () => void) => () => void;
  onUpdateStatus?: (
    listener: (status: DesktopUpdateStatus) => void,
  ) => () => void;
  /** True while the app opens the local mailbox, including any migrations. */
  onMailEngineOpening?: (listener: (opening: boolean) => void) => () => void;
  installUpdate?: () => Promise<void>;
  wipeMailbox?: () => Promise<unknown>;
  getDesktopHealth?: () => Promise<DesktopHealth | null>;
};

export type DesktopUpdateStatus =
  | { state: "downloading"; version: string; percent: number }
  | { state: "ready"; version: string }
  | null;

type DesktopDurationSummary = {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
};

type DesktopMailSyncFreshness = {
  provider: "google" | "microsoft";
  connection: "ready" | "offline" | "blocked_auth";
  newestInboxMessageAgeMs: number | null;
  streams: number;
  streamsBehind: number;
  streamsPaused: number;
  oldestPausedStreamCaughtUpAgeMs?: number | null;
  oldestStreamCaughtUpAgeMs: number | null;
};

/** Aggregated since the previous call from any window. */
export type DesktopHealth = {
  version: string;
  intervalMs: number;
  mainEventLoopDelayMs: DesktopDurationSummary | null;
  engine: {
    running: boolean;
    restarts: number;
    child: {
      eventLoopDelayMs: DesktopDurationSummary | null;
      sqliteReadMs: DesktopDurationSummary | null;
      sqliteWriteMs: DesktopDurationSummary | null;
      mailCommandMs?: DesktopDurationSummary | null;
      /** Missing from older desktop builds; one entry per local account. */
      mailSync?: DesktopMailSyncFreshness[] | null;
    } | null;
  } | null;
  mailboxBytes: number;
};

declare global {
  interface Window {
    inboxZeroDesktop?: InboxZeroDesktopApi;
  }
}

export function getInboxZeroDesktopApp(): InboxZeroDesktopApi | undefined {
  if (typeof window === "undefined") return;
  return window.inboxZeroDesktop;
}

export function shouldCheckForDesktopWebUpdate({
  isDesktopApp,
  isOnline,
  isVisible,
  lastCheckedAt,
  now,
}: {
  isDesktopApp: boolean;
  isOnline: boolean;
  isVisible: boolean;
  lastCheckedAt: number | null;
  now: number;
}): boolean {
  if (!isDesktopApp || !isOnline || !isVisible) return false;
  return (
    lastCheckedAt === null ||
    now < lastCheckedAt ||
    now - lastCheckedAt >= DESKTOP_WEB_UPDATE_CHECK_INTERVAL_MS
  );
}
