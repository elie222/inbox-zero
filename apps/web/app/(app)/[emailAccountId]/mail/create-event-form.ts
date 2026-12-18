import { addMinutes, format } from "date-fns";

// The guest field and defaults of the Create event dialog (B).

export type EventGuest = { email: string; name?: string };

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** One guest per line, as "Name <address>" or a bare address. */
export function formatGuestList(guests: EventGuest[]): string {
  return guests
    .map((guest) =>
      guest.name ? `${guest.name} <${guest.email}>` : guest.email,
    )
    .join("\n");
}

/**
 * Reads guests typed one per line or separated by commas or semicolons.
 * Returns the guests and any entries that are not an email address.
 */
export function parseGuestList(text: string): {
  guests: EventGuest[];
  invalid: string[];
} {
  const guests: EventGuest[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/[\n,;]+/)) {
    const entry = raw.trim();
    if (!entry) continue;
    const bracketed = /^(.*)<([^>]+)>$/.exec(entry);
    const email = (bracketed ? bracketed[2] : entry).trim().toLowerCase();
    const name = bracketed?.[1].trim().replace(/^"|"$/g, "") || undefined;
    if (!EMAIL.test(email)) {
      invalid.push(entry);
      continue;
    }
    if (seen.has(email)) continue;
    seen.add(email);
    guests.push(name ? { email, name } : { email });
  }
  return { guests, invalid };
}

/** The next full hour, for 30 minutes, as date-time field values. */
export function getDefaultEventTimes(now: Date = new Date()) {
  const start = new Date(now.getTime());
  start.setMinutes(0, 0, 0);
  const startAt = addMinutes(start, 60);
  return {
    start: format(startAt, "yyyy-MM-dd'T'HH:mm"),
    end: format(addMinutes(startAt, 30), "yyyy-MM-dd'T'HH:mm"),
  };
}

export function getBrowserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function getTimeZoneOptions(current: string) {
  const intl = Intl as typeof Intl & {
    supportedValuesOf?: (key: "timeZone") => string[];
  };
  const zones = new Set(intl.supportedValuesOf?.("timeZone") ?? []);
  zones.add("UTC");
  if (current) zones.add(current);
  return [...zones].sort();
}
