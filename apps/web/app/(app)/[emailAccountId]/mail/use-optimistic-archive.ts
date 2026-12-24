import { useLingui } from "@lingui/react/macro";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  nextOptimisticArchivePhase,
  type OptimisticArchivePhase,
} from "@/utils/mail-engine/mail-ui-policy";
import { recordMailStateTransition } from "./mail-debug-log";
import { useStableCallback } from "./use-stable-callback";
import { getListThreadKey, type ListThread } from "./types";

const AWAITING_SNAPSHOT_FALLBACK_MS = 10_000;

export function useOptimisticArchive(
  threads: ListThread[],
  enabled: boolean,
  scope: string,
) {
  const { t } = useLingui();
  const [pending, setPending] = useState<
    ReadonlyMap<string, OptimisticArchivePhase>
  >(() => new Map());
  const rowPositions = useRef<Map<string, number> | undefined>(undefined);
  const latestThreads = useRef(threads);
  latestThreads.current = threads;
  const fallbackTimers = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );

  useEffect(() => {
    const timers = fallbackTimers.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Reconcile pending entries only while this inbox view is active; non-inbox
  // or unsettled search views pass `enabled = false` and must not mark an
  // in-flight inbox archive as dropped.
  useEffect(() => {
    if (!enabled || pending.size === 0) return;
    const sourceKeys = new Set(threads.map(getListThreadKey));
    setPending((current) => {
      let changed = false;
      const next = new Map(current);
      for (const [scopedKey, phase] of current) {
        const [entryScope, threadKey] = parseScopedKey(scopedKey);
        if (entryScope !== scope) continue;
        const nextPhase = nextOptimisticArchivePhase(phase, {
          type: "source_updated",
          inSource: sourceKeys.has(threadKey),
        });
        if (nextPhase === phase) continue;
        changed = true;
        if (nextPhase === "visible") {
          next.delete(scopedKey);
          clearFallbackTimer(fallbackTimers.current, scopedKey);
        } else {
          next.set(scopedKey, nextPhase);
        }
      }
      return changed ? next : current;
    });
  }, [enabled, pending.size, scope, threads]);

  const visibleThreads = useMemo(
    () =>
      enabled && pending.size > 0
        ? threads.filter(
            (thread) =>
              !pending.has(JSON.stringify([scope, getListThreadKey(thread)])),
          )
        : threads,
    [enabled, pending, scope, threads],
  );
  useLayoutEffect(() => {
    const previousPositions = rowPositions.current;
    rowPositions.current = undefined;
    if (!previousPositions) return;

    for (const thread of visibleThreads) {
      const key = getListThreadKey(thread);
      const previousTop = previousPositions.get(key);
      if (previousTop === undefined) continue;
      const row = document.querySelector<HTMLElement>(
        `[data-mail-thread-key="${CSS.escape(key)}"]`,
      );
      if (!row) continue;
      for (const animation of row.getAnimations()) {
        if (animation.id === "mail-archive-shift") animation.cancel();
      }
      const offset = previousTop - row.getBoundingClientRect().top;
      if (!offset) continue;
      // Hold the empty space while focus moves on, then let the remaining rows close it.
      const animation = row.animate(
        [
          { transform: `translateY(${offset}px)` },
          { transform: "translateY(0)" },
        ],
        {
          delay: 100,
          duration: 100,
          easing: "cubic-bezier(0.2, 0, 0, 1)",
          fill: "backwards",
        },
      );
      animation.id = "mail-archive-shift";
    }
  }, [visibleThreads]);

  const clearPending = useStableCallback((keys: string[]) => {
    if (!keys.length) return;
    const scopedKeys = keys.map((key) => JSON.stringify([scope, key]));
    setPending((current) => {
      if (!scopedKeys.some((key) => current.has(key))) return current;
      const next = new Map(current);
      for (const scopedKey of scopedKeys) {
        const phase = current.get(scopedKey);
        if (!phase) continue;
        const nextPhase = nextOptimisticArchivePhase(phase, {
          type: "restored",
        });
        if (nextPhase === "visible") {
          next.delete(scopedKey);
          clearFallbackTimer(fallbackTimers.current, scopedKey);
        } else {
          next.set(scopedKey, nextPhase);
        }
      }
      return next;
    });
  });

  const archive = useStableCallback(
    async (keys: string[], submit: (keys: string[]) => Promise<string[]>) => {
      const scopedKeys = keys.map((key) => JSON.stringify([scope, key]));
      const startedAt = performance.now();
      if (enabled) {
        if (keys.length === 1)
          rowPositions.current = animateArchiveRow(keys[0]);
        setPending((current) => {
          const next = new Map(current);
          for (const scopedKey of scopedKeys) {
            clearFallbackTimer(fallbackTimers.current, scopedKey);
            next.set(
              scopedKey,
              nextOptimisticArchivePhase(current.get(scopedKey) ?? "visible", {
                type: "submit",
              }),
            );
          }
          return next;
        });
      }
      recordMailStateTransition("optimistic_archive:hide", {
        count: keys.length,
        keys: keys.slice(0, 10),
        enabled,
      });
      let queued: string[] | null = null;
      try {
        queued = await submit(keys);
        return queued;
      } catch {
        recordMailStateTransition("optimistic_archive:error", {
          count: keys.length,
          durationMs: Math.round(performance.now() - startedAt),
        });
        toast.error(t`Couldn't queue archiving`);
        return [];
      } finally {
        const queuedSet = new Set(queued ?? []);
        const sourceKeys = new Set(latestThreads.current.map(getListThreadKey));
        if (queued !== null) {
          const stillInSourceCount = queued.filter((key) =>
            sourceKeys.has(key),
          ).length;
          recordMailStateTransition("optimistic_archive:settled", {
            count: keys.length,
            queuedCount: queued.length,
            stillInSourceCount,
            durationMs: Math.round(performance.now() - startedAt),
          });
        }
        setPending((current) => {
          if (!scopedKeys.some((key) => current.has(key))) return current;
          const next = new Map(current);
          for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const scopedKey = scopedKeys[i];
            const phase = current.get(scopedKey);
            if (!phase) continue;
            const nextPhase = queuedSet.has(key)
              ? nextOptimisticArchivePhase(phase, {
                  type: "admitted",
                  stillInSource: sourceKeys.has(key),
                })
              : nextOptimisticArchivePhase(phase, { type: "rejected" });
            if (nextPhase === "visible") {
              next.delete(scopedKey);
              clearFallbackTimer(fallbackTimers.current, scopedKey);
            } else {
              next.set(scopedKey, nextPhase);
              scheduleFallbackClear(
                fallbackTimers.current,
                scopedKey,
                setPending,
              );
            }
          }
          return next;
        });
      }
    },
  );
  return { threads: visibleThreads, archive, clearPending };
}

function parseScopedKey(scopedKey: string): [string, string] {
  const parsed = JSON.parse(scopedKey) as [string, string];
  return [parsed[0], parsed[1]];
}

function clearFallbackTimer(
  timers: Map<string, ReturnType<typeof setTimeout>>,
  scopedKey: string,
) {
  const existing = timers.get(scopedKey);
  if (existing) {
    clearTimeout(existing);
    timers.delete(scopedKey);
  }
}

function scheduleFallbackClear(
  timers: Map<string, ReturnType<typeof setTimeout>>,
  scopedKey: string,
  setPending: React.Dispatch<
    React.SetStateAction<ReadonlyMap<string, OptimisticArchivePhase>>
  >,
) {
  clearFallbackTimer(timers, scopedKey);
  const timer = setTimeout(() => {
    timers.delete(scopedKey);
    setPending((current) => {
      if (current.get(scopedKey) !== "awaiting_snapshot") return current;
      const next = new Map(current);
      next.delete(scopedKey);
      return next;
    });
  }, AWAITING_SNAPSHOT_FALLBACK_MS);
  timers.set(scopedKey, timer);
}

function animateArchiveRow(key: string) {
  const row = document.querySelector<HTMLElement>(
    `[data-mail-thread-key="${CSS.escape(key)}"]`,
  );
  if (!row) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const bounds = row.getBoundingClientRect();
  if (!bounds.height || !bounds.width) return;
  const rows = Array.from(
    document.querySelectorAll<HTMLElement>("[data-mail-thread-key]"),
  );
  const positions = new Map<string, number>();
  // Offscreen rows do not need motion or layout measurements.
  for (let index = rows.indexOf(row) + 1; index < rows.length; index++) {
    const nextRow = rows[index];
    const top = nextRow.getBoundingClientRect().top;
    if (top > window.innerHeight + bounds.height) break;
    positions.set(nextRow.dataset.mailThreadKey!, top);
  }
  // Keep a visual copy so keyboard focus and the live list can advance immediately.
  const ghost = row.cloneNode(true) as HTMLElement;
  ghost.removeAttribute("data-mail-thread-key");
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  ghost.dataset.archiveExit = "";
  ghost.classList.add("bg-background", "overflow-hidden");
  Object.assign(ghost.style, {
    position: "fixed",
    top: `${bounds.top}px`,
    left: `${bounds.left}px`,
    width: `${bounds.width}px`,
    height: `${bounds.height}px`,
    pointerEvents: "none",
    zIndex: "50",
  });
  document.body.append(ghost);
  // Fade the content over an opaque backing so the next row's text cannot bleed through.
  const animation = (ghost.firstElementChild ?? ghost).animate(
    [
      { transform: "translateX(0)", opacity: 1 },
      { transform: "translateX(-32px)", opacity: 0 },
    ],
    { duration: 80, easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "forwards" },
  );
  animation.finished.finally(() => ghost.remove()).catch(() => {});
  return positions;
}
