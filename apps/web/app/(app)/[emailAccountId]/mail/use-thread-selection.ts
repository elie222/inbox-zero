"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { reconcileSelectionAnchors } from "@/utils/mail-engine/mail-ui-policy";
import { recordMailStateTransition } from "./mail-debug-log";

/**
 * Row selection for the mail list.
 *
 * Anchors are stored by thread key rather than positional index so rows
 * appearing or disappearing above the selection never corrupt an active
 * `Shift+J/K` or `Shift+Click` range.
 */
export function useThreadSelection(
  orderedIds: string[],
  viewIdentity?: string,
) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const anchorKey = useRef<string | null>(null);
  const baseSelection = useRef<ReadonlySet<string> | null>(null);
  const lastToggledKey = useRef<string | null>(null);
  const previousOrderedIds = useRef(orderedIds);
  const previousViewIdentity = useRef(viewIdentity);

  const resetAnchor = useCallback(() => {
    anchorKey.current = null;
    baseSelection.current = null;
  }, []);

  const clear = useCallback(() => {
    resetAnchor();
    lastToggledKey.current = null;
    setSelectedIds((current) => (current.size ? new Set() : current));
  }, [resetAnchor]);

  useEffect(() => {
    const viewChanged = previousViewIdentity.current !== viewIdentity;
    previousViewIdentity.current = viewIdentity;
    const previousIds = previousOrderedIds.current;
    previousOrderedIds.current = orderedIds;
    if (!viewChanged && hasSameOrder(previousIds, orderedIds)) return;

    const currentSelection = selectedIdsRef.current;
    const hadAnchor = anchorKey.current !== null;
    const hadLastToggled = lastToggledKey.current !== null;
    const reconciled = reconcileSelectionAnchors({
      orderedIds,
      selectedIds: [...currentSelection],
      anchorKey: viewChanged ? null : anchorKey.current,
      baseSelection:
        !viewChanged && baseSelection.current
          ? [...baseSelection.current]
          : null,
      lastToggledKey: viewChanged ? null : lastToggledKey.current,
    });
    anchorKey.current = reconciled.anchorKey;
    baseSelection.current = reconciled.baseSelection
      ? new Set(reconciled.baseSelection)
      : null;
    lastToggledKey.current = reconciled.lastToggledKey;

    if (currentSelection.size > 0 || hadAnchor || hadLastToggled) {
      recordMailStateTransition("selection:list_changed", {
        prevCount: previousIds.length,
        nextCount: orderedIds.length,
        selectedBefore: currentSelection.size,
        selectedAfter: reconciled.selectedIds.length,
        hadAnchor,
        keptAnchor: reconciled.anchorKey !== null,
        hadLastToggled,
        keptLastToggled: reconciled.lastToggledKey !== null,
      });
    }
    setSelectedIds((current) => {
      if (
        reconciled.selectedIds.length === current.size &&
        reconciled.selectedIds.every((id) => current.has(id))
      ) {
        return current;
      }
      return new Set(reconciled.selectedIds);
    });
  }, [orderedIds, viewIdentity]);

  const toggle = useCallback(
    (index: number) => {
      const id = orderedIds[index];
      if (!id) return;
      resetAnchor();
      lastToggledKey.current = id;
      setSelectedIds((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      });
    },
    [orderedIds, resetAnchor],
  );

  const selectAll = useCallback(() => {
    resetAnchor();
    lastToggledKey.current = null;
    setSelectedIds((current) => {
      if (
        current.size === orderedIds.length &&
        orderedIds.every((id) => current.has(id))
      ) {
        return current;
      }
      return new Set(orderedIds);
    });
  }, [orderedIds, resetAnchor]);

  // Shift+click: fill from the last individually toggled row to this one.
  const selectRangeTo = useCallback(
    (index: number) => {
      const fromKey = lastToggledKey.current;
      const from = fromKey ? orderedIds.indexOf(fromKey) : -1;
      if (from < 0) {
        toggle(index);
        return;
      }
      resetAnchor();
      setSelectedIds((current) =>
        addRange({ ids: orderedIds, base: current, from, to: index }),
      );
      const targetId = orderedIds[index];
      if (targetId) lastToggledKey.current = targetId;
    },
    [orderedIds, resetAnchor, toggle],
  );

  const extendTo = useCallback(
    (index: number, fromIndex: number) => {
      if (anchorKey.current === null) {
        const clampedFrom = Math.max(
          0,
          Math.min(fromIndex, orderedIds.length - 1),
        );
        anchorKey.current = orderedIds[clampedFrom] ?? null;
        baseSelection.current = selectedIds;
      }
      const anchor = anchorKey.current
        ? orderedIds.indexOf(anchorKey.current)
        : -1;
      const resolvedAnchor = anchor >= 0 ? anchor : fromIndex;
      const base = baseSelection.current ?? new Set<string>();
      setSelectedIds(
        addRange({ ids: orderedIds, base, from: resolvedAnchor, to: index }),
      );
      const clampedTo = Math.max(0, Math.min(index, orderedIds.length - 1));
      const targetId = orderedIds[clampedTo];
      if (targetId) lastToggledKey.current = targetId;
    },
    [orderedIds, selectedIds],
  );

  /** Selects exactly these rows, e.g. ones the assistant picked out. */
  const replace = useCallback(
    (ids: string[]) => {
      resetAnchor();
      lastToggledKey.current = null;
      setSelectedIds(new Set(ids));
    },
    [resetAnchor],
  );

  return useMemo(
    () => ({
      selectedIds,
      selectedCount: selectedIds.size,
      hasSelection: selectedIds.size > 0,
      isSelected: (id: string) => selectedIds.has(id),
      toggle,
      selectAll,
      selectRangeTo,
      extendTo,
      clear,
      replace,
    }),
    [selectedIds, toggle, selectAll, selectRangeTo, extendTo, clear, replace],
  );
}

function hasSameOrder(previousIds: string[], currentIds: string[]) {
  return (
    previousIds.length === currentIds.length &&
    previousIds.every((id, index) => id === currentIds[index])
  );
}

function addRange({
  ids,
  base,
  from,
  to,
}: {
  ids: string[];
  base: ReadonlySet<string>;
  from: number;
  to: number;
}): Set<string> {
  const next = new Set(base);
  const start = Math.max(0, Math.min(from, to));
  const end = Math.min(ids.length - 1, Math.max(from, to));
  for (let index = start; index <= end; index++) {
    const id = ids[index];
    if (id) next.add(id);
  }
  return next;
}
