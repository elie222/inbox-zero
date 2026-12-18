"use client";

import { useCallback, useRef, useState } from "react";
import useSWR from "swr";
import type { GetCalendarUpcomingEventsResponse } from "@/app/api/user/calendar/upcoming-events/route";
import {
  type CalendarView,
  getCalendarWindow,
  shiftCalendarDate,
} from "@/app/(app)/[emailAccountId]/mail/calendar-panel-dates";

export const CALENDAR_EVENTS_URL = "/api/user/calendar/upcoming-events";

// A day's events change rarely while the panel is open; a fresh fetch per
// day (or week) shown is enough, and stepping back reuses it.
const CALENDAR_DEDUPE_MS = 5 * 60 * 1000;

export type CalendarPanelState = ReturnType<typeof useCalendarPanel>;

/**
 * Open state, view and date of the mail screen's calendar panel. Opening
 * moves focus into the panel (its keys only work there) and closing returns
 * focus to wherever it was before.
 */
export function useCalendarPanel() {
  const [isOpen, setIsOpen] = useState(false);
  const [view, setView] = useState<CalendarView>("day");
  const [date, setDate] = useState(() => new Date());
  const [focusRequest, setFocusRequest] = useState(0);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const open = useCallback(() => {
    const active = document.activeElement;
    // Opened from the command palette, focus sits in a dialog that closes
    // as the panel opens; closing the panel then goes back to the mail.
    returnFocusRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      !active.closest('[role="dialog"], [cmdk-root]')
        ? active
        : null;
    setIsOpen(true);
    setFocusRequest((request) => request + 1);
  }, []);

  const close = useCallback(() => {
    setIsOpen(false);
    setView("day");
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    if (target?.isConnected) target.focus();
    else if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
  }, []);

  const toggle = useCallback(() => {
    if (isOpen) close();
    else open();
  }, [isOpen, open, close]);

  return {
    isOpen,
    view,
    date,
    focusRequest,
    open,
    close,
    toggle,
    today: useCallback(() => setDate(new Date()), []),
    step: useCallback(
      (direction: 1 | -1) =>
        setDate((current) => shiftCalendarDate(current, view, direction)),
      [view],
    ),
    setView,
    setDate,
  };
}

export function getCalendarEventsKey(date: Date, view: CalendarView) {
  const { start, end } = getCalendarWindow(date, view);
  const params = new URLSearchParams({
    start: start.toISOString(),
    end: end.toISOString(),
  });
  return `${CALENDAR_EVENTS_URL}?${params}`;
}

export function useCalendarEvents({
  date,
  view,
  enabled,
}: {
  date: Date;
  view: CalendarView;
  enabled: boolean;
}) {
  return useSWR<GetCalendarUpcomingEventsResponse>(
    enabled ? getCalendarEventsKey(date, view) : null,
    {
      dedupingInterval: CALENDAR_DEDUPE_MS,
      revalidateOnFocus: false,
      keepPreviousData: true,
    },
  );
}

/** Refreshes every day and week the panel has loaded, after an event is made. */
export function isCalendarEventsKey(key: unknown) {
  return typeof key === "string" && key.startsWith(CALENDAR_EVENTS_URL);
}
