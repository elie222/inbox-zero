import {
  formatAvailabilityLines,
  formatTimeZoneLabel,
} from "@/utils/calendar/format-availability";
import { escapeHtml } from "@/utils/string";

// What Share Availability inserts into a draft: one line per day with the
// picked free times, a line naming the time zone, and the picked booking
// links, each as a link that still reads as a URL in plain text.

export function rangeKey(range: { start: string; end: string }) {
  return `${range.start}/${range.end}`;
}

export function dateKeyToLocalDate(dateKey: string) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(year, month - 1, day);
}

export function buildAvailabilityHtml({
  ranges,
  links,
  timeZone,
  locale,
  timeZoneNote,
}: {
  ranges: { start: string; end: string }[];
  links: { title: string; url: string }[];
  timeZone: string;
  locale?: string;
  /** Localised sentence naming the zone, such as "Times are in {zone}." */
  timeZoneNote: (zone: string) => string;
}): string {
  const blocks: string[] = [];
  const lines = formatAvailabilityLines({ ranges, timeZone, locale });
  for (const line of lines) blocks.push(`<div>${escapeHtml(line)}</div>`);
  if (lines.length) {
    const zone = formatTimeZoneLabel({ timeZone, locale });
    blocks.push(`<div>${escapeHtml(timeZoneNote(zone))}</div>`);
  }
  for (const link of links) {
    const href = safeHref(link.url);
    if (!href) continue;
    blocks.push(
      `<div>${escapeHtml(link.title)}: <a href="${escapeHtml(href)}">${escapeHtml(link.url)}</a></div>`,
    );
  }
  if (lines.length && links.length)
    blocks.splice(lines.length + 1, 0, "<div><br></div>");
  return blocks.join("");
}

function safeHref(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}
