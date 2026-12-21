"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { addDays } from "date-fns";
import Link from "next/link";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  ArrowLeftIcon,
  CalendarDaysIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  MapPinIcon,
  UsersIcon,
  VideoIcon,
  XIcon,
} from "lucide-react";
import type { CalendarPanelEvent } from "@/app/api/user/calendar/upcoming-events/route";
import {
  type CalendarView,
  getAllDayDates,
  getCalendarDays,
  isSameCalendarDay,
  layoutDayEvents,
  splitDayEvents,
} from "@/app/(app)/[emailAccountId]/mail/calendar-panel-dates";
import {
  type CalendarPanelState,
  useCalendarEvents,
} from "@/app/(app)/[emailAccountId]/mail/use-calendar-panel";
import { Tooltip } from "@/components/Tooltip";
import { Button } from "@/components/ui/button";
import { useCalendars } from "@/hooks/useCalendars";
import { useShortcuts } from "@/lib/shortcuts/useShortcuts";
import { cn } from "@/utils";
import { prefixPath } from "@/utils/path";

const HOUR_HEIGHT = 44;
const SCROLL_TO_HOUR = 8;

type PanelEvent = Omit<CalendarPanelEvent, "startTime" | "endTime"> & {
  // Dates arrive as JSON strings.
  startTime: string | Date;
  endTime: string | Date;
};

/**
 * Superhuman's calendar beside the mail (0): a day, or with 0 again a week,
 * from every calendar switched on for the account. Its keys (T, N, P, Esc)
 * only work while it has focus, so they keep their mail meaning elsewhere.
 */
export function CalendarPanel({
  emailAccountId,
  panel,
}: {
  emailAccountId: string;
  panel: CalendarPanelState;
}) {
  const { t, i18n } = useLingui();
  const asideRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<PanelEvent | null>(null);
  const { view, date, focusRequest } = panel;
  const { data, error, isLoading } = useCalendarEvents({
    date,
    view,
    enabled: true,
  });
  const { data: calendars } = useCalendars();
  const hasCalendar = calendars
    ? calendars.connections.some((connection) => connection.isConnected)
    : true;
  const events = (data?.events ?? []) as PanelEvent[];
  const days = useMemo(() => getCalendarDays(date, view), [date, view]);
  const locale = i18n.locale;

  useEffect(() => {
    if (focusRequest) asideRef.current?.focus();
  }, [focusRequest]);

  // Each new day or week opens at the working morning.
  const windowKey = `${view}:${days[0].toDateString()}`;
  useEffect(() => {
    if (!windowKey) return;
    if (scrollRef.current)
      scrollRef.current.scrollTop = SCROLL_TO_HOUR * HOUR_HEIGHT;
  }, [windowKey]);

  const closeDetails = () => {
    setSelected(null);
    asideRef.current?.focus();
  };

  useShortcuts({
    calendarToday: () => {
      setSelected(null);
      panel.today();
    },
    calendarNext: () => {
      setSelected(null);
      panel.step(1);
    },
    calendarPrevious: () => {
      setSelected(null);
      panel.step(-1);
    },
    // 0 again: day, then week, then back to the mail. 2 flips day and week.
    calendarWeekView: (event) => {
      setSelected(null);
      if (view === "day") panel.setView("week");
      else if (event?.key === "2") panel.setView("day");
      else panel.close();
    },
    calendarBack: () => {
      if (selected) closeDetails();
      else panel.close();
    },
  });

  const title = formatWindowTitle(days, view, locale);

  return (
    <aside
      aria-label={t`Calendar`}
      className={cn(
        "flex min-h-0 shrink-0 flex-col border-border border-l bg-card outline-none",
        view === "week" ? "w-[44rem] max-w-[60vw]" : "w-80",
      )}
      data-shortcut-zone="calendar"
      data-testid="calendar-panel"
      ref={asideRef}
      tabIndex={-1}
    >
      <div className="flex items-center gap-1 border-border border-b px-3 py-2">
        <CalendarDaysIcon className="size-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 truncate px-1 font-medium text-sm">
          {title}
        </h2>
        <Tooltip shortcuts={["calendarToday"]}>
          <Button
            onClick={() => {
              setSelected(null);
              panel.today();
            }}
            size="xs-2"
            type="button"
            variant="ghostMuted"
          >
            <Trans>Today</Trans>
          </Button>
        </Tooltip>
        <Tooltip shortcuts={["calendarPrevious"]}>
          <Button
            aria-label={view === "day" ? t`Previous day` : t`Previous week`}
            onClick={() => panel.step(-1)}
            size="iconXs"
            type="button"
            variant="ghostMuted"
          >
            <ChevronLeftIcon className="size-4" />
          </Button>
        </Tooltip>
        <Tooltip shortcuts={["calendarNext"]}>
          <Button
            aria-label={view === "day" ? t`Next day` : t`Next week`}
            onClick={() => panel.step(1)}
            size="iconXs"
            type="button"
            variant="ghostMuted"
          >
            <ChevronRightIcon className="size-4" />
          </Button>
        </Tooltip>
        <Tooltip shortcuts={["calendarWeekView"]}>
          <Button
            aria-pressed={view === "week"}
            onClick={() => panel.setView(view === "day" ? "week" : "day")}
            size="xs-2"
            type="button"
            variant="ghostMuted"
          >
            {view === "day" ? <Trans>Week</Trans> : <Trans>Day</Trans>}
          </Button>
        </Tooltip>
        <Tooltip shortcuts={["calendarBack"]}>
          <Button
            aria-label={t`Close calendar`}
            onClick={panel.close}
            size="iconXs"
            type="button"
            variant="ghostMuted"
          >
            <XIcon className="size-4" />
          </Button>
        </Tooltip>
      </div>

      {!hasCalendar ? (
        <div className="space-y-3 px-5 py-6 text-muted-foreground text-sm">
          <p>
            <Trans>Connect a calendar to see your events here.</Trans>
          </p>
          <Button asChild size="sm" variant="outline">
            <Link href={prefixPath(emailAccountId, "/calendars")}>
              <Trans>Connect calendar</Trans>
            </Link>
          </Button>
        </div>
      ) : data?.calendarsEnabled === false ? (
        <div className="space-y-3 px-5 py-6 text-muted-foreground text-sm">
          <p>
            <Trans>
              No calendar is switched on. Choose the calendars to show in the
              calendar settings.
            </Trans>
          </p>
          <Button asChild size="sm" variant="outline">
            <Link href={prefixPath(emailAccountId, "/calendars")}>
              <Trans>Calendar settings</Trans>
            </Link>
          </Button>
        </div>
      ) : selected ? (
        <EventDetails event={selected} locale={locale} onBack={closeDetails} />
      ) : (
        <>
          {error ? (
            <p className="px-4 py-2 text-destructive text-xs" role="alert">
              <Trans>Couldn't load your calendar.</Trans>
            </p>
          ) : data && data.complete === false ? (
            <p className="px-4 py-2 text-muted-foreground text-xs">
              <Trans>Some calendars couldn't be read.</Trans>
            </p>
          ) : null}
          <AllDayRow
            days={days}
            events={events}
            onSelect={setSelected}
            showDayNames={view === "week"}
            locale={locale}
          />
          <div
            className="relative min-h-0 flex-1 overflow-y-auto"
            ref={scrollRef}
          >
            <Timeline
              days={days}
              events={events}
              loading={isLoading && !data}
              locale={locale}
              onSelect={setSelected}
            />
          </div>
        </>
      )}
    </aside>
  );
}

function AllDayRow({
  days,
  events,
  onSelect,
  showDayNames,
  locale,
}: {
  days: Date[];
  events: PanelEvent[];
  onSelect: (event: PanelEvent) => void;
  showDayNames: boolean;
  locale: string;
}) {
  const perDay = days.map((day) => splitDayEvents(events, day).allDay);
  const dayName = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
  });
  const today = new Date();
  if (!showDayNames && perDay.every((list) => list.length === 0)) return null;

  return (
    <div className="flex border-border border-b pl-12 text-xs">
      {days.map((day, index) => (
        <div
          className="min-w-0 flex-1 space-y-1 border-border border-l px-1 py-1 first:border-l-0"
          key={day.toISOString()}
        >
          {showDayNames ? (
            <div
              className={cn(
                "truncate text-center text-muted-foreground",
                isSameCalendarDay(day, today) && "font-semibold text-primary",
              )}
            >
              {dayName.format(day)}
            </div>
          ) : null}
          {perDay[index].map((event) => (
            <button
              className="block w-full truncate rounded bg-primary/15 px-1.5 py-0.5 text-left text-foreground hover:bg-primary/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              key={eventKey(event)}
              onClick={() => onSelect(event)}
              type="button"
            >
              {event.title}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

function Timeline({
  days,
  events,
  loading,
  locale,
  onSelect,
}: {
  days: Date[];
  events: PanelEvent[];
  loading: boolean;
  locale: string;
  onSelect: (event: PanelEvent) => void;
}) {
  const { t } = useLingui();
  const hourFormat = new Intl.DateTimeFormat(locale, { hour: "numeric" });
  const timeFormat = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
  });
  const now = useNow();
  const hours = Array.from({ length: 24 }, (_, hour) => hour);

  return (
    <div className="relative flex" style={{ height: 24 * HOUR_HEIGHT }}>
      <div className="w-12 shrink-0">
        {hours.map((hour) => (
          <div
            className="-translate-y-1.5 pr-2 text-right text-[10px] text-muted-foreground"
            key={hour}
            style={{ height: HOUR_HEIGHT }}
          >
            {hour === 0 ? "" : hourFormat.format(new Date(2000, 0, 1, hour))}
          </div>
        ))}
      </div>
      {days.map((day) => {
        const { timed } = splitDayEvents(events, day);
        const isToday = isSameCalendarDay(day, now);
        const nowMinutes = now.getHours() * 60 + now.getMinutes();
        return (
          <div
            aria-busy={loading || undefined}
            className="relative min-w-0 flex-1 border-border border-l"
            key={day.toISOString()}
          >
            {hours.map((hour) => (
              <div
                className="border-border/60 border-t"
                key={hour}
                style={{ height: HOUR_HEIGHT }}
              />
            ))}
            {isToday ? (
              <div
                aria-hidden
                className="absolute right-0 left-0 z-10 h-px bg-red-500"
                style={{ top: (nowMinutes / 60) * HOUR_HEIGHT }}
              />
            ) : null}
            {layoutDayEvents(timed, day).map((item) => {
              const start = new Date(item.event.startTime);
              const end = new Date(item.event.endTime);
              const time = `${timeFormat.format(start)} – ${timeFormat.format(end)}`;
              return (
                <button
                  aria-label={t`${item.event.title}, ${time}`}
                  className={cn(
                    "absolute overflow-hidden rounded border border-primary/30 bg-primary/15 px-1.5 py-0.5 text-left text-[11px] text-foreground leading-tight hover:bg-primary/25 focus-visible:z-20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    item.event.userDeclined && "line-through opacity-60",
                  )}
                  key={eventKey(item.event)}
                  onClick={() => onSelect(item.event)}
                  style={{
                    top: (item.startMinutes / 60) * HOUR_HEIGHT,
                    height: Math.max(
                      (item.durationMinutes / 60) * HOUR_HEIGHT - 2,
                      14,
                    ),
                    left: `calc(${(item.column / item.columns) * 100}% + 2px)`,
                    width: `calc(${100 / item.columns}% - 4px)`,
                  }}
                  type="button"
                >
                  <span className="block truncate font-medium">
                    {item.event.title}
                  </span>
                  {item.durationMinutes >= 45 ? (
                    <span className="block truncate text-muted-foreground">
                      {time}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function EventDetails({
  event,
  locale,
  onBack,
}: {
  event: PanelEvent;
  locale: string;
  onBack: () => void;
}) {
  const start = new Date(event.startTime);
  const end = new Date(event.endTime);
  const dayFormat = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
  const timeFormat = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
  });
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => backRef.current?.focus(), []);
  const description = event.description
    ? stripTags(event.description).trim()
    : "";
  const attendees = event.attendees.filter((attendee) => attendee.email);

  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-sm">
      <Button
        className="-ml-2"
        onClick={onBack}
        ref={backRef}
        size="xs-2"
        type="button"
        variant="ghostMuted"
      >
        <ArrowLeftIcon className="mr-1 size-3.5" />
        <Trans>Back</Trans>
      </Button>
      <div>
        <h3 className="font-medium text-base text-foreground">{event.title}</h3>
        <p className="mt-1 text-muted-foreground">
          {event.isAllDay
            ? formatAllDayDates(event, dayFormat)
            : `${dayFormat.format(start)} · ${timeFormat.format(start)} – ${timeFormat.format(end)}`}
        </p>
        {event.calendarName ? (
          <p className="text-muted-foreground text-xs">{event.calendarName}</p>
        ) : null}
      </div>

      {event.videoConferenceLink || event.eventUrl ? (
        <div className="flex flex-wrap gap-2">
          {event.videoConferenceLink ? (
            <Button asChild size="sm">
              <a
                href={event.videoConferenceLink}
                rel="noopener noreferrer"
                target="_blank"
              >
                <VideoIcon className="mr-2 size-4" />
                <Trans>Join meeting</Trans>
              </a>
            </Button>
          ) : null}
          {event.eventUrl ? (
            <Button asChild size="sm" variant="outline">
              <a
                href={event.eventUrl}
                rel="noopener noreferrer"
                target="_blank"
              >
                <ExternalLinkIcon className="mr-2 size-4" />
                <Trans>Open in calendar</Trans>
              </a>
            </Button>
          ) : null}
        </div>
      ) : null}

      {event.location ? (
        <p className="flex gap-2 text-foreground">
          <MapPinIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <span className="break-words">{event.location}</span>
        </p>
      ) : null}

      {attendees.length ? (
        <div className="space-y-1">
          <p className="flex items-center gap-2 text-muted-foreground text-xs">
            <UsersIcon className="size-3.5" />
            <Plural value={attendees.length} one="# guest" other="# guests" />
          </p>
          <ul className="space-y-0.5">
            {attendees.slice(0, 30).map((attendee) => (
              <li
                className={cn(
                  "truncate",
                  attendee.declined && "text-muted-foreground line-through",
                )}
                key={attendee.email}
              >
                {attendee.name
                  ? `${attendee.name} <${attendee.email}>`
                  : attendee.email}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {description ? (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">
          {description}
        </p>
      ) : null}
    </div>
  );
}

function formatWindowTitle(days: Date[], view: CalendarView, locale: string) {
  if (view === "day")
    return new Intl.DateTimeFormat(locale, {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(days[0]);
  const format = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  return format.formatRange(days[0], days.at(-1) ?? days[0]);
}

// An all-day event's dates, read as dates and not as midnight UTC, so they
// show the same day in every time zone. The end is exclusive.
export function formatAllDayDates(
  event: Pick<PanelEvent, "startTime" | "endTime">,
  dayFormat: Intl.DateTimeFormat,
) {
  const { start, end } = getAllDayDates(event);
  const last = addDays(end, -1);
  return isSameCalendarDay(start, last)
    ? dayFormat.format(start)
    : dayFormat.formatRange(start, last);
}

function eventKey(event: PanelEvent) {
  return `${event.calendarId ?? ""}:${event.id}:${new Date(event.startTime).getTime()}`;
}

function stripTags(html: string) {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function useNow() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}
