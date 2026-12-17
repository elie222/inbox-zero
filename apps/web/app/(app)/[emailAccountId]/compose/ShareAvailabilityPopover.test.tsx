// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getShareAvailabilityAction } from "@/utils/actions/calendar-event";
import { ShareAvailabilityPopover } from "./ShareAvailabilityPopover";

vi.mock("@/utils/actions/calendar-event", () => ({
  getShareAvailabilityAction: vi.fn(),
}));

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(
  globalThis as unknown as { ResizeObserver?: typeof MockResizeObserver }
).ResizeObserver = MockResizeObserver;

afterEach(cleanup);

describe("ShareAvailabilityPopover", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getShareAvailabilityAction).mockResolvedValue({
      data: {
        timezone: "Europe/Berlin",
        workingHours: "settings",
        calendarConnected: true,
        durationMinutes: 30,
        days: [
          {
            date: "2026-12-18",
            ranges: [
              {
                start: "2026-12-18T08:00:00.000Z",
                end: "2026-12-18T09:00:00.000Z",
              },
              {
                start: "2026-12-18T13:00:00.000Z",
                end: "2026-12-18T14:00:00.000Z",
              },
            ],
          },
          { date: "2026-12-21", ranges: [] },
        ],
        bookingLinks: [
          { title: "Intro call", url: "https://mail.example.com/book/intro" },
        ],
      },
    } as never);
  });

  it("inserts the ticked free times and booking link into the draft", async () => {
    const editor = { focus: vi.fn(), insertHtml: vi.fn(() => true) };
    const onOpenChange = vi.fn();
    render(
      <ShareAvailabilityPopover
        editorRef={{ current: editor as never }}
        emailAccountId="account-1"
        onOpenChange={onOpenChange}
        open
        shortcutOwnerId="owner-1"
      />,
    );

    await screen.findByText("Intro call");
    // The browser's zone goes along for accounts with no time zone set.
    expect(getShareAvailabilityAction).toHaveBeenCalledWith("account-1", {
      durationMinutes: 30,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(screen.getByText("No free time")).toBeTruthy();

    const checkboxes = screen.getAllByRole("checkbox");
    // Untick the afternoon, tick the booking link.
    fireEvent.click(checkboxes[1]);
    fireEvent.click(checkboxes[2]);
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));

    await waitFor(() => expect(editor.insertHtml).toHaveBeenCalledOnce());
    const [html] = editor.insertHtml.mock.calls[0] as unknown as [string];
    expect(html).toContain("9:00");
    expect(html).not.toContain("14:00");
    expect(html).toContain("Europe/Berlin");
    expect(html).toContain('href="https://mail.example.com/book/intro"');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows why free times are missing", async () => {
    vi.mocked(getShareAvailabilityAction).mockResolvedValue({
      serverError: "Your calendar could not be read",
    } as never);

    render(
      <ShareAvailabilityPopover
        editorRef={{ current: null }}
        emailAccountId="account-1"
        onOpenChange={vi.fn()}
        open
        shortcutOwnerId="owner-1"
      />,
    );

    expect((await screen.findByRole("alert")).textContent).toContain(
      "could not be read",
    );
    expect(
      (screen.getByRole("button", { name: "Insert" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});
