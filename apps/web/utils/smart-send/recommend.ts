import { TZDate } from "@date-fns/tz";

// Superhuman's Smart Send: send at the time the recipients usually answer the
// user, inside working hours. Pure functions here, so the history fetch and
// cache in suggest.ts stay separate from the arithmetic.

/** Working hours a suggestion may fall in, in the user's time zone. */
export const SMART_SEND_WORK_START_HOUR = 8;
export const SMART_SEND_WORK_END_HOUR = 18;
/** Below this many replies in working hours, history says too little. */
export const SMART_SEND_MIN_SAMPLES = 5;
/** The default when history says too little: the next weekday at 9:00. */
export const SMART_SEND_DEFAULT_HOUR = 9;
/** A suggestion is never sooner than this, so it is still a scheduled send. */
export const SMART_SEND_MIN_LEAD_MS = 15 * 60 * 1000;

export type SmartSendSuggestion = {
  sendAt: Date;
  timeZone: string;
  /** "history" when replies decided the hour, "default" when too few did. */
  source: "history" | "default";
  /** Hour of day (0 to 23, in timeZone) the suggestion starts. */
  hour: number;
  /** Replies in working hours on weekdays the suggestion is based on. */
  samples: number;
  /** How many of those fell in the suggested hour. */
  peakSamples: number;
  recipientCount: number;
  /** One line explaining the choice, in English, for API and MCP clients. */
  reason: string;
};

export function getSafeTimeZone(timeZone: string | null | undefined) {
  if (!timeZone) return "UTC";
  try {
    Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return timeZone;
  } catch {
    return "UTC";
  }
}

function isWeekday(date: TZDate) {
  const day = date.getDay();
  return day !== 0 && day !== 6;
}

/**
 * Counts, per hour of day in the user's time zone, the replies that came in
 * on a weekday inside working hours.
 */
export function buildReplyHourHistogram(
  timestamps: readonly number[],
  timeZone: string,
) {
  const histogram = new Array<number>(24).fill(0);
  for (const timestamp of timestamps) {
    if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
    const zoned = new TZDate(timestamp, timeZone);
    if (!isWeekday(zoned)) continue;
    const hour = zoned.getHours();
    if (hour < SMART_SEND_WORK_START_HOUR || hour >= SMART_SEND_WORK_END_HOUR)
      continue;
    histogram[hour]++;
  }
  return histogram;
}

/** The next weekday moment at `hour`:00 in timeZone at least the lead away. */
export function nextWeekdayAtHour({
  hour,
  now,
  timeZone,
}: {
  hour: number;
  now: Date;
  timeZone: string;
}) {
  const earliest = now.getTime() + SMART_SEND_MIN_LEAD_MS;
  const today = new TZDate(now.getTime(), timeZone);
  for (let offset = 0; offset < 8; offset++) {
    const candidate = new TZDate(
      today.getFullYear(),
      today.getMonth(),
      today.getDate() + offset,
      hour,
      0,
      0,
      0,
      timeZone,
    );
    if (isWeekday(candidate) && candidate.getTime() >= earliest)
      return new Date(candidate.getTime());
  }
  // Unreachable: eight days always hold a weekday after the lead time.
  return new Date(earliest);
}

export function recommendSendTime({
  timestamps,
  recipientCount,
  now,
  timeZone: requestedTimeZone,
}: {
  /** When the recipients wrote to the user, in epoch milliseconds. */
  timestamps: readonly number[];
  recipientCount: number;
  now: Date;
  timeZone: string | null | undefined;
}): SmartSendSuggestion {
  const timeZone = getSafeTimeZone(requestedTimeZone);
  const histogram = buildReplyHourHistogram(timestamps, timeZone);
  const samples = histogram.reduce((sum, count) => sum + count, 0);
  const they = recipientCount > 1 ? "These recipients" : "They";

  if (samples < SMART_SEND_MIN_SAMPLES) {
    const sendAt = nextWeekdayAtHour({
      hour: SMART_SEND_DEFAULT_HOUR,
      now,
      timeZone,
    });
    return {
      sendAt,
      timeZone,
      source: "default",
      hour: SMART_SEND_DEFAULT_HOUR,
      samples,
      peakSamples: 0,
      recipientCount,
      reason: `Too few replies to learn from yet, so the next weekday at ${formatHour(SMART_SEND_DEFAULT_HOUR)}, when most people work through their inbox.`,
    };
  }

  // Ties go to the earlier hour: the email then waits at the top of the inbox.
  let hour = SMART_SEND_WORK_START_HOUR;
  for (
    let candidate = SMART_SEND_WORK_START_HOUR;
    candidate < SMART_SEND_WORK_END_HOUR;
    candidate++
  ) {
    if (histogram[candidate] > histogram[hour]) hour = candidate;
  }
  const peakSamples = histogram[hour];
  return {
    sendAt: nextWeekdayAtHour({ hour, now, timeZone }),
    timeZone,
    source: "history",
    hour,
    samples,
    peakSamples,
    recipientCount,
    reason: `${they} usually reply to you between ${formatHour(hour)} and ${formatHour(hour + 1)} on weekdays (${peakSamples} of ${samples} replies).`,
  };
}

function formatHour(hour: number) {
  return `${String(hour).padStart(2, "0")}:00`;
}
