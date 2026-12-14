/** @vitest-environment jsdom */

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BookingLinkLocationType } from "@/generated/prisma/enums";
import { ConfigureBookingLinkDialog } from "./ConfigureBookingLinkDialog";

(globalThis as { React?: typeof React }).React = React;

const mockUseBookingLinks = vi.fn();
const mockUseAccount = vi.fn();

vi.mock("@/hooks/useBookingLinks", () => ({
  useBookingLinks: () => mockUseBookingLinks(),
}));

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => mockUseAccount(),
}));

vi.mock("@/utils/actions/booking", () => ({
  deleteBookingLinkAction: vi.fn(),
  updateBookingLinkAction: vi.fn(),
}));

const mockUpdate = vi.fn();
vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ executeAsync: mockUpdate, isExecuting: false }),
}));

afterEach(() => {
  cleanup();
});

describe("ConfigureBookingLinkDialog", () => {
  beforeEach(() => {
    mockUpdate.mockReset().mockResolvedValue({ data: { success: true } });
    mockUseAccount.mockReturnValue({ emailAccountId: "email-account-id" });
    mockUseBookingLinks.mockReturnValue({ data: bookingLinksData() });
  });

  it("keeps local edits while refreshed fields stay out of the update", () => {
    const link = bookingLinksData().bookingLinks[0];
    const props = { onClose: vi.fn(), onSaved: vi.fn() };
    const { rerender } = render(
      <ConfigureBookingLinkDialog {...props} link={link} />,
    );
    const title = screen.getByLabelText("What guests see");
    fireEvent.change(title, { target: { value: "Office hours" } });
    rerender(
      <ConfigureBookingLinkDialog
        {...props}
        link={{ ...link, slug: "new-link", minimumNoticeMinutes: 180 }}
      />,
    );
    expect(screen.getByDisplayValue("new-link")).toBeTruthy();
    expect(screen.getByDisplayValue("Office hours")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockUpdate).toHaveBeenCalledWith({
      id: link.id,
      title: "Office hours",
    });
  });

  it("shows the server default account and provider even when a newer primary appears first", () => {
    const data = bookingLinksData();
    data.calendarConnections.unshift({
      id: "newer",
      email: "other@example.com",
      provider: "microsoft",
      calendars: [
        { ...data.calendarConnections[0].calendars[0], id: "newer-primary" },
      ],
    });
    mockUseBookingLinks.mockReturnValue({ data });
    render(
      <ConfigureBookingLinkDialog
        link={{
          ...data.bookingLinks[0],
          destinationCalendarId: null,
          destinationCalendar: null,
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(
      screen.getByText("Add Google Meet to calendar events."),
    ).toBeTruthy();
    expect(screen.getByRole("combobox").textContent).toContain(
      "user@example.com",
    );
  });

  it("keeps the saved video setting visible when the pinned calendar is disabled", () => {
    const data = bookingLinksData();
    data.calendarConnections[0].calendars[0].isEnabled = false;
    mockUseBookingLinks.mockReturnValue({
      data: { ...data, defaultDestinationCalendarId: null },
    });
    const link = data.bookingLinks[0];
    render(
      <ConfigureBookingLinkDialog
        link={link}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const toggle = screen.getByRole("switch", {
      name: "Toggle video conferencing",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.getByText("Add Google Meet to calendar events."),
    ).toBeTruthy();
    expect(screen.getByRole("combobox").textContent).toContain("Disabled");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockUpdate).toHaveBeenCalledWith({
      id: link.id,
      locationType: BookingLinkLocationType.CUSTOM,
    });
  });

  it("keeps the automatic destination when editing a title", () => {
    const link = {
      ...bookingLinksData().bookingLinks[0],
      destinationCalendarId: null,
      destinationCalendar: null,
    };
    render(
      <ConfigureBookingLinkDialog
        link={link}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByRole("combobox").textContent).toContain("Default");
    fireEvent.change(screen.getByLabelText("What guests see"), {
      target: { value: "Workshop" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockUpdate).toHaveBeenCalledWith({ id: link.id, title: "Workshop" });
  });

  it.each([
    BookingLinkLocationType.PHONE,
    BookingLinkLocationType.IN_PERSON,
  ])("preserves %s when video is toggled on and back off", (locationType) => {
    const link = { ...bookingLinksData().bookingLinks[0], locationType };
    render(
      <ConfigureBookingLinkDialog
        link={link}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const toggle = screen.getByRole("switch", {
      name: "Toggle video conferencing",
    });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockUpdate).toHaveBeenCalledWith({ id: link.id });
  });

  it.each([
    ["General", "Cancel"],
    ["Advanced", "Close"],
  ])("dismisses %s without refreshing saved data", (tab, button) => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(
      <ConfigureBookingLinkDialog
        link={bookingLinksData().bookingLinks[0]}
        onClose={onClose}
        onSaved={onSaved}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: tab }));
    fireEvent.click(screen.getByText(button, { exact: true }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("does not show calendar availability as a booking link configuration tab", () => {
    render(
      <ConfigureBookingLinkDialog
        link={bookingLinksData().bookingLinks[0]}
        onClose={() => {}}
        onSaved={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "General" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Advanced" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Availability" })).toBeNull();
  });
});

function bookingLinksData() {
  return {
    defaultDestinationCalendarId: "calendar-id",
    timezone: "UTC",
    bookingLinks: [
      {
        id: "booking-link-id",
        slug: "booking-link",
        title: "Booking link",
        description: "",
        isActive: true,
        durationMinutes: 30,
        locationType: BookingLinkLocationType.GOOGLE_MEET,
        locationValue: null,
        minimumNoticeMinutes: 120,
        maxDaysAhead: 60,
        destinationCalendarId: "calendar-id",
        destinationCalendar: {
          id: "calendar-id",
          name: "Primary calendar",
          calendarId: "primary",
          primary: true,
        },
        timezone: "UTC",
        windows: [],
      },
    ],
    calendarConnections: [
      {
        id: "connection-id",
        provider: "google",
        email: "user@example.com",
        calendars: [
          {
            id: "calendar-id",
            name: "Primary calendar",
            primary: true,
            timezone: "UTC",
            isEnabled: true,
          },
        ],
      },
    ],
  };
}
