/** Superhuman's split tabs stop counting at 999 and show "999+" instead. */
export const SPLIT_COUNT_CAP = 999;

/** The count shown on a split tab, or null when there is nothing to show. */
export function splitCountLabel(count: number | undefined): string | null {
  if (count == null || !Number.isFinite(count) || count <= 0) return null;
  if (count > SPLIT_COUNT_CAP) return `${SPLIT_COUNT_CAP}+`;
  return String(Math.floor(count));
}
