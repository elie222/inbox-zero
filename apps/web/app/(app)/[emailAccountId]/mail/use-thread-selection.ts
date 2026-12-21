"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * Row selection for the mail list.
 *
 * Anchored range extension is the subtle part: `Shift+J/K` must grow and shrink a
 * range from where the user started extending, without discarding selections they
 * made before that. So the selection at the moment extension begins is kept as a
 * base and the anchored range is layered on top of it each keystroke.
 */
export function useThreadSelection(
  orderedIds: string[],
  /** Identifies the view; a whole-view selection never carries to another. */
  viewKey?: string,
) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const anchorIndex = useRef<number | null>(null);
  const baseSelection = useRef<ReadonlySet<string> | null>(null);
  const lastToggledIndex = useRef<number | null>(null);
  const previousOrderedIds = useRef(orderedIds);
  const previousViewKey = useRef(viewKey);
  // Superhuman's "Select all": every conversation in the view, including the
  // ones not loaded yet. Rows that load later join the selection, and the next
  // bulk action runs on the server for the whole view.
  const [isAllInView, setIsAllInView] = useState(false);

  const resetAnchor = useCallback(() => {
    anchorIndex.current = null;
    baseSelection.current = null;
  }, []);

  const clear = useCallback(() => {
    resetAnchor();
    lastToggledIndex.current = null;
    setIsAllInView(false);
    setSelectedIds((current) => (current.size ? new Set() : current));
  }, [resetAnchor]);

  useEffect(() => {
    const previousIds = previousOrderedIds.current;
    previousOrderedIds.current = orderedIds;
    const viewChanged = previousViewKey.current !== viewKey;
    previousViewKey.current = viewKey;
    if (viewChanged && isAllInView) {
      resetAnchor();
      lastToggledIndex.current = null;
      setIsAllInView(false);
      setSelectedIds(new Set());
      return;
    }
    if (hasSameOrder(previousIds, orderedIds)) return;

    const visibleIds = new Set(orderedIds);
    resetAnchor();
    lastToggledIndex.current = null;
    if (isAllInView) {
      setSelectedIds(visibleIds);
      return;
    }
    setSelectedIds((current) => {
      if ([...current].every((id) => visibleIds.has(id))) return current;

      return new Set([...current].filter((id) => visibleIds.has(id)));
    });
  }, [orderedIds, viewKey, resetAnchor, isAllInView]);

  const toggle = useCallback(
    (index: number) => {
      const id = orderedIds[index];
      if (!id) return;
      resetAnchor();
      lastToggledIndex.current = index;
      setIsAllInView(false);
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
    setIsAllInView(false);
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

  /** Superhuman's "Select all from here": this row to the end of the list. */
  const selectFrom = useCallback(
    (index: number) => {
      resetAnchor();
      lastToggledIndex.current = null;
      setIsAllInView(false);
      setSelectedIds(new Set(getIdsFrom(orderedIds, index)));
    },
    [orderedIds, resetAnchor],
  );

  /** Every conversation in the view, loaded or not. */
  const selectAllInView = useCallback(() => {
    resetAnchor();
    lastToggledIndex.current = null;
    setIsAllInView(true);
    setSelectedIds(new Set(orderedIds));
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
      setIsAllInView(false);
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
      setIsAllInView(false);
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
      setIsAllInView(false);
      setSelectedIds(new Set(ids));
    },
    [resetAnchor],
  );

  return useMemo(
    () => ({
      selectedIds,
      selectedCount: selectedIds.size,
      // A whole-view selection stays on while the view is still empty or
      // loading, so the next action can still run for the whole view.
      hasSelection: selectedIds.size > 0 || isAllInView,
      isAllInView,
      isSelected: (id: string) => selectedIds.has(id),
      toggle,
      selectAll,
      selectFrom,
      selectAllInView,
      selectRangeTo,
      extendTo,
      clear,
      replace,
    }),
    [
      selectedIds,
      isAllInView,
      toggle,
      selectAll,
      selectFrom,
      selectAllInView,
      selectRangeTo,
      extendTo,
      clear,
      replace,
    ],
  );
}

export function getIdsFrom(ids: string[], index: number): string[] {
  return ids.slice(Math.min(Math.max(0, index), ids.length));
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
