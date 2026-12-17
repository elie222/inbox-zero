/**
 * Splits marked "hide when empty" that have nothing in them, so the tab strip
 * and Tab / Shift+Tab can pass over them. The open split always stays, and a
 * split whose count has not loaded yet stays too, so tabs don't flicker out.
 */
export function hiddenEmptySplitIds({
  splits,
  countsById,
  activeSplitId,
}: {
  splits: readonly { id: string; hideWhenEmpty?: boolean }[];
  countsById: ReadonlyMap<string, number> | undefined;
  activeSplitId: string | null;
}): string[] {
  if (!countsById) return [];
  return splits
    .filter(
      (split) =>
        split.hideWhenEmpty &&
        split.id !== activeSplitId &&
        countsById.get(split.id) === 0,
    )
    .map((split) => split.id);
}

/** The next split for Tab (1) or Shift+Tab (-1), passing over hidden ones. */
export function nextVisibleSplitId({
  splitIds,
  activeSplitId,
  step,
  hiddenIds,
}: {
  splitIds: readonly string[];
  activeSplitId: string | null;
  step: 1 | -1;
  hiddenIds: ReadonlySet<string>;
}): string | undefined {
  const visible = splitIds.filter(
    (id) => id === activeSplitId || !hiddenIds.has(id),
  );
  if (!visible.length) return;
  const index = activeSplitId ? visible.indexOf(activeSplitId) : -1;
  return visible[(index + step + visible.length) % visible.length];
}
