// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect, useState } from "react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_SHORTCUT_SCOPES } from "@/lib/shortcuts/registry";
import { ShortcutsProvider } from "@/lib/shortcuts/ShortcutsProvider";
import { CommandDialog, CommandInput } from "@/components/ui/command";
import { CalendarPanel, formatAllDayDates } from "./CalendarPanel";
import { useCalendarPanel } from "./use-calendar-panel";

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const today = new Date(2026, 11, 17, 10, 0);

function eventAt(id: string, title: string, day: number, hour: number) {
  return {
    id,
    title,
    attendees: [{ email: "guest@example.com", name: "Guest" }],
    startTime: new Date(2026, 11, day, hour).toISOString(),
    endTime: new Date(2026, 11, day, hour + 1).toISOString(),
    calendarId: "cal-1",
    calendarName: "Work",
    videoConferenceLink: "https://meet.example.com/abc",
    eventUrl: "https://calendar.example.com/event",
    location: "Room 4",
  };
}

describe("CalendarPanel", () => {
  let fetcher: (key: string | [string, string]) => Promise<unknown>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(today);
    fetcher = vi.fn(async (key: string | [string, string]) => {
      const url = Array.isArray(key) ? key[0] : key;
      if (url.startsWith("/api/user/calendars"))
        return { connections: [{ isConnected: true, calendars: [] }] };
      const start = new Date(
        new URL(url, "http://x").searchParams.get("start")!,
      );
      return {
        complete: true,
        events:
          start.getDate() === 17
            ? [eventAt("e1", "Project review", 17, 14)]
            : start.getDate() === 18
              ? [eventAt("e2", "Planning", 18, 9)]
              : [
                  eventAt("e1", "Project review", 17, 14),
                  eventAt("e2", "Planning", 18, 9),
                ],
      };
    });
  });

  it("shows the day's events and a meeting's details and link", async () => {
    renderPanel(fetcher);

    fireEvent.click(
      await screen.findByRole("button", { name: /Project review/ }),
    );

    expect(screen.getByRole("link", { name: /Join meeting/ })).toHaveProperty(
      "href",
      "https://meet.example.com/abc",
    );
    expect(screen.getByText("Room 4")).toBeTruthy();
    expect(screen.getByText("Guest <guest@example.com>")).toBeTruthy();
  });

  it("moves with N and T, opens the week with 0 and closes with Escape", async () => {
    const onClose = vi.fn();
    renderPanel(fetcher, onClose);
    const panel = await screen.findByTestId("calendar-panel");
    await screen.findByRole("button", { name: /Project review/ });
    expect(document.activeElement).toBe(panel);

    press(panel, "n");
    expect(
      await screen.findByRole("button", { name: /Planning/ }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Project review/ })).toBeNull();

    press(panel, "t");
    await screen.findByRole("button", { name: /Project review/ });

    press(panel, "0");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Day" })).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: /Planning/ })).toBeTruthy();

    press(panel, "Escape");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("points to the calendar settings when no calendar is switched on", async () => {
    renderPanel(
      vi.fn(async (key: string | [string, string]) => {
        const url = Array.isArray(key) ? key[0] : key;
        if (url.startsWith("/api/user/calendars"))
          return { connections: [{ isConnected: true, calendars: [] }] };
        return { complete: true, calendarsEnabled: false, events: [] };
      }),
    );

    expect(await screen.findByText(/No calendar is switched on/)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Calendar settings" }),
    ).toHaveProperty("href", expect.stringContaining("/calendars"));
    expect(screen.queryByText("Some calendars couldn't be read.")).toBeNull();
  });

  it("takes focus when opened from the command palette", async () => {
    vi.useRealTimers();
    render(
      <SWRConfig
        value={{ fetcher, provider: () => new Map(), dedupingInterval: 0 }}
      >
        <ShortcutsProvider scopes={MAIL_SHORTCUT_SCOPES}>
          <PaletteHarness />
        </ShortcutsProvider>
      </SWRConfig>,
    );
    const mailList = screen.getByRole("button", { name: "Mail list" });
    mailList.focus();
    fireEvent.click(mailList);
    const input = await screen.findByPlaceholderText("Type a command");
    await waitFor(() => expect(document.activeElement).toBe(input));

    // The palette closes and runs the command in the same handler, as
    // CommandK's executeCommand does.
    fireEvent.click(screen.getByRole("button", { name: "Calendar" }));

    const panel = await screen.findByTestId("calendar-panel");
    // Let the palette's own focus restore (a timeout after it unmounts) run.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByPlaceholderText("Type a command")).toBeNull();
    expect(
      document.activeElement?.closest('[data-shortcut-zone="calendar"]'),
    ).toBe(panel);

    // Closing goes back to the mail, not to the palette that is gone.
    press(panel, "Escape");
    await waitFor(() =>
      expect(screen.queryByTestId("calendar-panel")).toBeNull(),
    );
    expect(document.activeElement).toBe(document.body);
  });
});

describe("formatAllDayDates", () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTz;
  });

  const dayFormat = () =>
    new Intl.DateTimeFormat("en-GB", {
      weekday: "long",
      day: "numeric",
      month: "long",
    });

  it.each([
    "Europe/Berlin",
    "America/New_York",
    "UTC",
  ])("shows an all-day event's own date in %s", (zone) => {
    process.env.TZ = zone;
    expect(
      formatAllDayDates(
        {
          startTime: "2026-12-15T00:00:00.000Z",
          endTime: "2026-12-16T00:00:00.000Z",
        },
        dayFormat(),
      ),
    ).toBe("Tuesday 15 December");
    expect(
      formatAllDayDates(
        {
          startTime: "2026-12-15T00:00:00.000Z",
          endTime: "2026-12-18T00:00:00.000Z",
        },
        dayFormat(),
      ),
    ).toMatch(/^Tuesday 15 .*Thursday 17 December$/);
  });
});

function press(target: Element, key: string) {
  act(() => {
    fireEvent.keyDown(target, { key, code: key === "Escape" ? key : "" });
  });
}

function renderPanel(fetcher: (key: string) => unknown, onClose = vi.fn()) {
  return render(
    <SWRConfig
      value={{ fetcher, provider: () => new Map(), dedupingInterval: 0 }}
    >
      <ShortcutsProvider scopes={MAIL_SHORTCUT_SCOPES}>
        <Harness onClose={onClose} />
      </ShortcutsProvider>
    </SWRConfig>,
  );
}

function Harness({ onClose }: { onClose: () => void }) {
  const panel = useCalendarPanel();
  const { open } = panel;
  useEffect(() => {
    open();
  }, [open]);
  if (!panel.isOpen) return null;
  return (
    <CalendarPanel
      emailAccountId="account-1"
      panel={{
        ...panel,
        close: () => {
          onClose();
          panel.close();
        },
      }}
    />
  );
}

function PaletteHarness() {
  const panel = useCalendarPanel();
  const [paletteOpen, setPaletteOpen] = useState(false);
  return (
    <>
      <button onClick={() => setPaletteOpen(true)} type="button">
        Mail list
      </button>
      <CommandDialog
        commandProps={{ shouldFilter: false }}
        onOpenChange={setPaletteOpen}
        open={paletteOpen}
      >
        <CommandInput placeholder="Type a command" />
        <button
          onClick={() => {
            setPaletteOpen(false);
            panel.toggle();
          }}
          type="button"
        >
          Calendar
        </button>
      </CommandDialog>
      {panel.isOpen ? (
        <CalendarPanel emailAccountId="account-1" panel={panel} />
      ) : null}
    </>
  );
}
