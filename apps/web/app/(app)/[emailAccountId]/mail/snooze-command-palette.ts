import type { I18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import * as chrono from "chrono-node";
import type { SnoozeMode } from "@inboxzero/mail-core/commands";
import type { Command } from "@/lib/commands/types";
import { formatDayAtTime } from "@/utils/date";

/** The two dated modes Tab switches between on the Remind me page. */
export type DatedSnoozeMode = Exclude<SnoozeMode, "someday">;

/** Superhuman's default: a reminder only returns if nobody replied. */
export const DEFAULT_SNOOZE_MODE: DatedSnoozeMode = "if_no_reply";

export function toggleSnoozeMode(mode: DatedSnoozeMode): DatedSnoozeMode {
  return mode === "if_no_reply" ? "regardless" : "if_no_reply";
}

/**
 * Tab (or Shift+Tab) on the Remind me page switches the mode, as in Superhuman.
 * Modified Tabs keep their browser meaning.
 */
export function isSnoozeModeToggleKey(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}) {
  return (
    event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey
  );
}

export function buildSnoozeCommandPalette({
  now = new Date(),
  mode: requestedMode = DEFAULT_SNOOZE_MODE,
  supportsModes = true,
  onSnooze,
  query,
  i18n,
}: {
  i18n: I18n;
  now?: Date;
  /** Applies to dated choices; Someday always parks with no date. */
  mode?: DatedSnoozeMode;
  /**
   * False in an older desktop app, whose mail engine drops the mode: only
   * plain timed reminders are offered there, and no Someday.
   */
  supportsModes?: boolean;
  onSnooze: (until: Date | null, mode: SnoozeMode) => void;
  query: string;
}): Command[] {
  const mode = supportsModes ? requestedMode : "regardless";
  const normalizedQuery = query.trim().toLowerCase();
  const duration = parseSnoozeDuration(normalizedQuery, now, i18n);
  if (duration) {
    return [
      {
        id: "mail-snooze-duration",
        label: duration.label,
        section: "actions",
        priority: 0,
        action: () => onSnooze(duration.until, mode),
      },
    ];
  }

  const presets = getSnoozePresets(now, i18n, normalizedQuery);
  const someday = supportsModes
    ? getSomedayCommand(i18n, normalizedQuery, onSnooze)
    : null;
  const naturalLanguageDate =
    presets.length || someday ? null : parseSnoozeDate(query, now, i18n.locale);
  if (naturalLanguageDate) {
    return [
      {
        id: "mail-snooze-natural-language",
        label: t(i18n)`Remind me ${formatDayAtTime(naturalLanguageDate, i18n)}`,
        section: "actions",
        priority: 0,
        keywords: [query],
        action: () => onSnooze(naturalLanguageDate, mode),
      },
    ];
  }

  const dated: Command[] = presets.map((preset, index) => ({
    id: `mail-snooze-${preset.id}`,
    label: preset.label,
    description: formatDayAtTime(preset.until, i18n),
    section: "actions",
    priority: index,
    keywords: ["snooze", "later", "remind", preset.id, preset.label],
    action: () => onSnooze(preset.until, mode),
  }));
  return someday ? [...dated, { ...someday, priority: dated.length }] : dated;
}

function getSomedayCommand(
  i18n: I18n,
  normalizedQuery: string,
  onSnooze: (until: Date | null, mode: SnoozeMode) => void,
): Command | null {
  const label = t(i18n)`Someday`;
  const matches =
    !normalizedQuery ||
    label.toLowerCase().includes(normalizedQuery) ||
    "someday".includes(normalizedQuery);
  if (!matches) return null;
  return {
    id: "mail-snooze-someday",
    label,
    description: t(i18n)`No date`,
    section: "actions",
    priority: 0,
    keywords: ["snooze", "someday", "later", "no date", label],
    action: () => onSnooze(null, "someday"),
  };
}

export function parseSnoozeDate(
  input: string,
  now = new Date(),
  locale = "en",
) {
  // English stays as a fallback: people often type dates in English anyway.
  const parsers = [LOCALE_DATE_PARSERS[locale], chrono.casual].filter(
    (parser) => parser !== undefined,
  );
  // Keep the parse that understood the most of the input, so a locale parser
  // that only recognises "3pm" in "next Friday at 3pm" can't win. Ties go to
  // the app language.
  let result: chrono.ParsedResult | undefined;
  for (const parser of parsers) {
    const parsed = parser.parse(input.trim(), now, { forwardDate: true })[0];
    if (parsed && (!result || parsed.text.length > result.text.length)) {
      result = parsed;
    }
  }
  if (!result) return null;

  const date = result.start.date();
  if (!result.start.isCertain("hour")) date.setHours(9, 0, 0, 0);
  if (date <= now) return null;

  return date;
}

const LOCALE_DATE_PARSERS: Partial<Record<string, chrono.Chrono>> = {
  es: chrono.es.casual,
  fr: chrono.fr.casual,
  de: chrono.de.casual,
  "pt-BR": chrono.pt.casual,
  it: chrono.it.casual,
  nl: chrono.nl.casual,
  ja: chrono.ja.casual,
  "zh-CN": chrono.zh.hans.casual,
};

const MORNING_HOUR = 9;
const SUNDAY = 0;
const FRIDAY = 5;
const SATURDAY = 6;

export function getSnoozePresets(now: Date, i18n: I18n, query = "") {
  const candidates = [
    {
      id: "in-1-hour",
      label: t(i18n)`In 1 hour`,
      until: new Date(now.getTime() + 60 * 60 * 1000),
    },
    {
      id: "in-3-hours",
      label: t(i18n)`In 3 hours`,
      until: new Date(now.getTime() + 3 * 60 * 60 * 1000),
    },
    {
      id: "tomorrow",
      label: t(i18n)`Tomorrow`,
      until: atHour(now, 1, MORNING_HOUR),
    },
    {
      id: "end-of-week",
      label: t(i18n)`End of week`,
      until: laterThisWeek(now, FRIDAY),
    },
    {
      id: "this-weekend",
      label: t(i18n)`This weekend`,
      until: now.getDay() === SUNDAY ? null : laterThisWeek(now, SATURDAY),
    },
    {
      id: "next-week",
      label: t(i18n)`Next week`,
      until: atHour(now, daysUntilNextMonday(now), MORNING_HOUR),
    },
  ];

  const seen = new Set<number>();
  return candidates.flatMap(({ until, ...preset }) => {
    if (!until || !preset.label.toLowerCase().includes(query)) return [];
    const key = until.getTime();
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ ...preset, until }];
  });
}

function atHour(now: Date, daysFromNow: number, hour: number) {
  const date = new Date(now);
  date.setDate(date.getDate() + daysFromNow);
  date.setHours(hour, 0, 0, 0);
  return date;
}

function laterThisWeek(now: Date, weekday: number) {
  const daysAhead = weekday - now.getDay();
  return daysAhead > 0 ? atHour(now, daysAhead, MORNING_HOUR) : null;
}

function daysUntilNextMonday(now: Date) {
  return (8 - now.getDay()) % 7 || 7;
}

function parseSnoozeDuration(query: string, now: Date, i18n: I18n) {
  const match = /^(?:in\s+)?(\d+)\s*([a-z]+)(?:\s+from now)?$/.exec(query);
  if (!match) return null;

  const amount = Number(match[1]);
  const unit = getDurationUnit(match[2]);
  if (!unit || !amount) return null;

  const until = new Date(
    now.getTime() + amount * (unit === "hour" ? 60 : 1) * 60_000,
  );
  if (Number.isNaN(until.getTime())) return null;

  const label = new Intl.RelativeTimeFormat(i18n.locale).format(amount, unit);
  return {
    until,
    label: label[0].toLocaleUpperCase(i18n.locale) + label.slice(1),
  };
}

function getDurationUnit(prefix: string) {
  if ("hours".startsWith(prefix) || prefix === "hr" || prefix === "hrs")
    return "hour";
  if ("minutes".startsWith(prefix) || prefix === "mins") return "minute";
  return null;
}
