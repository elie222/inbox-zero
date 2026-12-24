"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { recordMailStateTransition } from "./mail-debug-log";

/**
 * Row selection for the mail list.
 *
 * Anchored range extension is the subtle part: `Shift+J/K` must grow and shrink a
 * range from where the user started extending, without discarding selections they
 * made before that. So the selection at the moment extension begins is kept as a
 * base and the anchored range is layered on top of it each keystroke.
 */
export function useThreadSelection(orderedIds: string[]) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const anchorIndex = useRef<number | null>(null);
  const baseSelection = useRef<ReadonlySet<string> | null>(null);
  const lastToggledIndex = useRef<number | null>(null);
  const previousOrderedIds = useRef(orderedIds);

  const resetAnchor = useCallback(() => {
    anchorIndex.current = null;
    baseSelection.current = null;
  }, []);

  const clear = useCallback(() => {
    resetAnchor();
    lastToggledIndex.current = null;
    setSelectedIds((current) => (current.size ? new Set() : current));
  }, [resetAnchor]);

  useEffect(() => {
    const previousIds = previousOrderedIds.current;
    previousOrderedIds.current = orderedIds;
    if (hasSameOrder(previousIds, orderedIds)) return;

    const visibleIds = new Set(orderedIds);
    const hadAnchor = anchorIndex.current !== null;
    const hadLastToggled = lastToggledIndex.current !== null;
    resetAnchor();
    lastToggledIndex.current = null;
    const currentSelection = selectedIdsRef.current;
    const selectedAfter = [...currentSelection].filter((id) =>
      visibleIds.has(id),
    ).length;
    if (currentSelection.size > 0 || hadAnchor || hadLastToggled) {
      recordMailStateTransition("selection:list_changed", {
        prevCount: previousIds.length,
        nextCount: orderedIds.length,
        selectedBefore: currentSelection.size,
        selectedAfter,
        hadAnchor,
        hadLastToggled,
      });
    }
    setSelectedIds((current) => {
      if ([...current].every((id) => visibleIds.has(id))) return current;

      return new Set([...current].filter((id) => visibleIds.has(id)));
    });
  }, [orderedIds, resetAnchor]);

  const toggle = useCallback(
    (index: number) => {
      const id = orderedIds[index];
      if (!id) return;
      resetAnchor();
      lastToggledIndex.current = index;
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
    lastToggledIndex.current = null;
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
      const from = lastToggledIndex.current;
      if (from === null) {
        toggle(index);
        return;
      }
      resetAnchor();
      setSelectedIds((current) =>
        addRange({ ids: orderedIds, base: current, from, to: index }),
      );
      lastToggledIndex.current = index;
    },
    [orderedIds, resetAnchor, toggle],
  );

  const extendTo = useCallback(
    (index: number, fromIndex: number) => {
      if (anchorIndex.current === null) {
        anchorIndex.current = fromIndex;
        baseSelection.current = selectedIds;
      }
      const anchor = anchorIndex.current;
      const base = baseSelection.current ?? new Set<string>();
      setSelectedIds(
        addRange({ ids: orderedIds, base, from: anchor, to: index }),
      );
      lastToggledIndex.current = index;
    },
    [orderedIds, selectedIds],
  );

  /** Selects exactly these rows, e.g. ones the assistant picked out. */
  const replace = useCallback(
    (ids: string[]) => {
      resetAnchor();
      lastToggledIndex.current = null;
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
