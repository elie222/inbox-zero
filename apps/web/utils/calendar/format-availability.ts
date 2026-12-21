// Turns free times into the lines Share Availability inserts into a draft.
// Kept free of server imports so the composer can use it.

export type AvailabilityRangeInput = { start: string; end: string };

export function formatAvailabilityLines({
  ranges,
  timeZone,
  locale,
}: {
  ranges: AvailabilityRangeInput[];
  timeZone: string;
  locale?: string;
}): string[] {
  const dayFormat = new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  const timeFormat = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  });

  const byDay = new Map<string, string[]>();
  const sorted = [...ranges].sort((a, b) => a.start.localeCompare(b.start));
  for (const range of sorted) {
    const start = new Date(range.start);
    const end = new Date(range.end);
    const day = dayFormat.format(start);
    const times = byDay.get(day) ?? [];
    times.push(`${timeFormat.format(start)} – ${timeFormat.format(end)}`);
    byDay.set(day, times);
  }

  return [...byDay].map(([day, times]) => `${day}: ${times.join(", ")}`);
}

/** "Central European Standard Time (Europe/Berlin)", or the id alone. */
export function formatTimeZoneLabel({
  timeZone,
  locale,
  at = new Date(),
}: {
  timeZone: string;
  locale?: string;
  at?: Date;
}): string {
  const name = new Intl.DateTimeFormat(locale, {
    timeZone,
    timeZoneName: "long",
  })
    .formatToParts(at)
    .find((part) => part.type === "timeZoneName")?.value;
  return name && name !== timeZone ? `${name} (${timeZone})` : timeZone;
}
