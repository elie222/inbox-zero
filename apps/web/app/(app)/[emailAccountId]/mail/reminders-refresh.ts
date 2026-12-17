import type { SnoozedThreadsResponse } from "@/app/api/user/snoozed-threads/route";

/** Refresh shortly after the next reminder is due, so it leaves the list. */
const DUE_REFRESH_DELAY_MS = 5000;
const MIN_REFRESH_MS = 15_000;
// SWR stops polling at 0 and a focus refresh does not start it again, so an
// empty list keeps a slow refresh to notice a reminder set elsewhere.
const EMPTY_REFRESH_MS = 60_000;
// Browsers run a longer timer at once, which would refresh in a loop.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * SWR reads the interval again only after a timed refresh, so every result,
 * the first load and an empty list included, has to schedule the next one.
 */
export function nextDueRefreshMs(
  pages: SnoozedThreadsResponse[] | undefined,
  now = Date.now(),
) {
  if (!pages) return MIN_REFRESH_MS;
  const next = pages
    .flatMap((page) => page.threads)
    // Someday reminders have no date and never fall due by themselves.
    .flatMap((thread) =>
      thread.scheduledFor ? [new Date(thread.scheduledFor).getTime()] : [],
    )
    .filter((time) => Number.isFinite(time))
    .sort((a, b) => a - b)[0];
  if (next === undefined) return EMPTY_REFRESH_MS;
  return Math.min(
    Math.max(next - now + DUE_REFRESH_DELAY_MS, MIN_REFRESH_MS),
    MAX_TIMER_DELAY_MS,
  );
}

/** Pages can overlap when a reminder fires between two page loads. */
export function uniqueReminders(pages: SnoozedThreadsResponse[] | undefined) {
  const seen = new Set<string>();
  return (pages ?? [])
    .flatMap((page) => page.threads)
    .filter((thread) => {
      if (seen.has(thread.id)) return false;
      seen.add(thread.id);
      return true;
    });
}
