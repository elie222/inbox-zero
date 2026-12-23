"use client";

import { closeDraftSession } from "@/utils/mail-engine/compose-policy";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

type DraftAutosaveSession = {
  cancel: () => void;
  active?: Promise<void>;
};

const sessions = new Map<string, DraftAutosaveSession>();
const MAX_CLOSED_SAVE_FAILURES = 5;
// Saves retry every few seconds, so a one-off failure (a dropped request when
// the tab wakes up) fixes itself before the user needs to know about it.
const FAILURES_BEFORE_ERROR = 3;

// Thrown by `save` when retrying can never succeed, such as when the draft no
// longer exists in the mailbox. Autosave stops and shows the message at once.
export class DraftAutosaveHaltedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DraftAutosaveHaltedError";
  }
}

export function useProviderDraftAutosave<T>({
  enabled,
  sessionKey,
  getContent,
  save,
  minIntervalMs = 0,
}: {
  enabled: boolean;
  sessionKey?: string;
  getContent: () => T | undefined;
  save: (content: T) => Promise<void>;
  /** Spaces out timed saves; closing, hiding, or going online still save. */
  minIntervalMs?: number;
}) {
  const [error, setError] = useState("");
  const latest = useRef({ enabled, getContent, save, minIntervalMs });
  latest.current = { enabled, getContent, save, minIntervalMs };
  const lastSaveStartedAt = useRef(0);
  const dirty = useRef(false);
  const pendingContent = useRef<T | undefined>(undefined);
  const savedSnapshot = useRef<string | undefined>(undefined);
  const activeSave = useRef<Promise<void> | undefined>(undefined);
  const status = useRef<"running" | "paused" | "halted" | "superseded">(
    "running",
  );
  const mounted = useRef(true);
  const closedSaveFailures = useRef(0);
  const consecutiveFailures = useRef(0);
  const cleanup = useRef<() => void>(() => {});

  // Edits made before saving is enabled are saved once it is.
  const capture = useCallback(() => {
    if (status.current === "running") dirty.current = true;
  }, []);

  const readPendingContent = useCallback(() => {
    if (!dirty.current || !latest.current.enabled) return;
    dirty.current = false;
    pendingContent.current = latest.current.getContent();
  }, []);

  const isPendingContentSaved = useCallback(() => {
    readPendingContent();
    return (
      pendingContent.current === undefined ||
      JSON.stringify(pendingContent.current) === savedSnapshot.current
    );
  }, [readPendingContent]);

  const flush = useCallback(() => {
    if (activeSave.current) return activeSave.current;
    if (!navigator.onLine || !latest.current.enabled) return Promise.resolve();
    readPendingContent();
    const content = pendingContent.current;
    if (status.current !== "running" || content === undefined)
      return Promise.resolve();
    const snapshot = JSON.stringify(content);
    if (snapshot === savedSnapshot.current) return Promise.resolve();
    const session = sessionKey ? sessions.get(sessionKey) : undefined;
    const request = Promise.resolve(session?.active)
      .then(async () => {
        if (status.current !== "running") return;
        lastSaveStartedAt.current = Date.now();
        await latest.current.save(content);
        savedSnapshot.current = snapshot;
        closedSaveFailures.current = 0;
        consecutiveFailures.current = 0;
        if (mounted.current) setError("");
      })
      .catch((error: unknown) => {
        if (error instanceof DraftAutosaveHaltedError) {
          status.current = "halted";
          if (mounted.current) setError(error.message);
          return;
        }
        if (!mounted.current) {
          closedSaveFailures.current += 1;
          if (closedSaveFailures.current >= MAX_CLOSED_SAVE_FAILURES)
            status.current = "halted";
        }
        consecutiveFailures.current += 1;
        if (
          mounted.current &&
          consecutiveFailures.current >= FAILURES_BEFORE_ERROR
        )
          setError(
            error instanceof Error
              ? error.message
              : "Could not sync draft to your mailbox. Retrying…",
          );
      })
      .finally(() => {
        activeSave.current = undefined;
        if (session?.active === request) session.active = undefined;
        if (
          !mounted.current &&
          (status.current !== "running" || isPendingContentSaved())
        )
          cleanup.current();
      });
    activeSave.current = request;
    if (session) session.active = request;
    return request;
  }, [isPendingContentSaved, readPendingContent, sessionKey]);

  const stop = useCallback(async () => {
    if (status.current === "running") status.current = "paused";
    await activeSave.current;
    if (sessionKey) await sessions.get(sessionKey)?.active;
  }, [sessionKey]);
  const resume = useCallback(() => {
    if (status.current !== "paused") return;
    status.current = "running";
    capture();
  }, [capture]);

  // The editor handle detaches before passive cleanups run, so read the last
  // keystrokes while it is still mounted and let the unmount flush save them.
  useLayoutEffect(() => () => readPendingContent(), [readPendingContent]);

  useEffect(() => {
    const previous = sessionKey ? sessions.get(sessionKey) : undefined;
    // Effect replay can cancel this same hook while it inherits a pending save.
    previous?.cancel();
    mounted.current = true;
    status.current = "running";
    const session = {
      cancel: () => {
        status.current = "superseded";
        cleanup.current();
      },
      active: previous?.active,
    };
    if (sessionKey) sessions.set(sessionKey, session);
    const timer = setInterval(() => {
      if (Date.now() - lastSaveStartedAt.current < latest.current.minIntervalMs)
        return;
      flush();
    }, 3000);
    const flushLatest = () =>
      activeSave.current ? activeSave.current.then(flush) : flush();
    const onHidden = () => {
      if (document.visibilityState === "hidden") flushLatest();
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("online", flushLatest);
    cleanup.current = () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("online", flushLatest);
      if (!sessionKey) return;
      // A quick reopen and close can inherit a write without starting one.
      // Keep it discoverable until it settles, even across another reopen.
      const release = () => {
        if (sessions.get(sessionKey) === session) sessions.delete(sessionKey);
      };
      if (session.active) session.active.then(release);
      else release();
    };
    return () => {
      mounted.current = false;
      const running = Boolean(sessionKey) && status.current === "running";
      const saving = Boolean(activeSave.current);
      const decision = closeDraftSession(
        running,
        saving,
        running && !saving && isPendingContentSaved(),
      );
      if (decision === "release") cleanup.current();
      flushLatest();
    };
  }, [flush, isPendingContentSaved, sessionKey]);

  return { capture, stop, resume, error };
}
