// Superhuman's Get Me To Zero offers these ages. Shared by the dialog, the
// server and MCP, so they always mean the same cut-off.

export const GET_ME_TO_ZERO_AGES = [
  "1d",
  "1w",
  "2w",
  "1m",
  "3m",
  "6m",
  "1y",
] as const;
export type GetMeToZeroAge = (typeof GET_ME_TO_ZERO_AGES)[number];

/** How long a bulk action stays listed under Bulk Actions and can be undone. */
export const BULK_RUN_UNDO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Mail received before the returned time is older than `age`. */
export function ageToCutoff(age: GetMeToZeroAge, now: Date = new Date()) {
  const cutoff = new Date(now);
  switch (age) {
    case "1d":
      return new Date(now.getTime() - DAY_MS);
    case "1w":
      return new Date(now.getTime() - 7 * DAY_MS);
    case "2w":
      return new Date(now.getTime() - 14 * DAY_MS);
    case "1m":
      cutoff.setUTCMonth(cutoff.getUTCMonth() - 1);
      return cutoff;
    case "3m":
      cutoff.setUTCMonth(cutoff.getUTCMonth() - 3);
      return cutoff;
    case "6m":
      cutoff.setUTCMonth(cutoff.getUTCMonth() - 6);
      return cutoff;
    case "1y":
      cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
      return cutoff;
  }
}

/** True while a run is recent enough to be listed and undone. */
export function isWithinUndoWindow(createdAt: Date, now: Date = new Date()) {
  return now.getTime() - createdAt.getTime() < BULK_RUN_UNDO_WINDOW_MS;
}
