// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCalendarEventAction,
  draftCalendarEventAction,
} from "@/utils/actions/calendar-event";
import { CreateEventDialog } from "./CreateEventDialog";

vi.mock("@/utils/actions/calendar-event", () => ({
  draftCalendarEventAction: vi.fn(),
  createCalendarEventAction: vi.fn(),
}));
vi.mock("@/components/Toast", () => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

afterEach(cleanup);

// Radix measures its checkbox with ResizeObserver, which jsdom lacks.
class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(
  globalThis as unknown as { ResizeObserver?: typeof MockResizeObserver }
).ResizeObserver = MockResizeObserver;

const request = {
  emailAccountId: "account-1",
  messageIds: ["m1", "m2"],
  subject: "Re: Project review",
};

describe("CreateEventDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(draftCalendarEventAction).mockResolvedValue({
      data: {
        title: "Project review",
        start: "2026-12-18T14:00",
        end: "2026-12-18T15:00",
        timeZone: "Europe/Berlin",
        location: "Room 4",
        description: null,
        attendees: [{ email: "guest@example.com", name: "Guest" }],
        timeFound: true,
        cached: false,
        startsInPast: false,
      },
    } as never);
    vi.mocked(createCalendarEventAction).mockResolvedValue({
      data: {
        id: "evt-1",
        provider: "google",
        eventUrl: null,
        videoConferenceLink: null,
        start: "2026-12-18T13:00:00.000Z",
        end: "2026-12-18T14:00:00.000Z",
        timeZone: "Europe/Berlin",
        invited: ["guest@example.com"],
      },
    } as never);
  });

  it("shows the drafted event and saves only the confirmed, edited values", async () => {
    const onClose = vi.fn();
    renderDialog(onClose);

    const title = await screen.findByLabelText("Title");
    expect(draftCalendarEventAction).toHaveBeenCalledWith("account-1", {
      messageIds: ["m1", "m2"],
    });
    expect((title as HTMLInputElement).value).toBe("Project review");
    expect((screen.getByLabelText("Guests") as HTMLTextAreaElement).value).toBe(
      "Guest <guest@example.com>",
    );
    expect(createCalendarEventAction).not.toHaveBeenCalled();

    fireEvent.change(title, { target: { value: "Plan review" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(createCalendarEventAction).toHaveBeenCalledWith("account-1", {
      title: "Plan review",
      start: "2026-12-18T14:00",
      end: "2026-12-18T15:00",
      timeZone: "Europe/Berlin",
      attendees: [{ email: "guest@example.com", name: "Guest" }],
      location: "Room 4",
      description: undefined,
      calendarId: undefined,
      addVideoCall: false,
    });
  });

  it("falls back to an empty form named after the subject when drafting fails", async () => {
    vi.mocked(draftCalendarEventAction).mockResolvedValue({
      serverError: "No AI access",
    } as never);
    renderDialog();

    const title = await screen.findByLabelText("Title");
    expect((title as HTMLInputElement).value).toBe("Project review");
    expect((screen.getByLabelText("Guests") as HTMLTextAreaElement).value).toBe(
      "",
    );
  });

  it("warns when the drafted time has already passed", async () => {
    const { data } = await vi.mocked(draftCalendarEventAction)(
      "account-1" as never,
      {} as never,
    );
    vi.mocked(draftCalendarEventAction).mockResolvedValue({
      data: { ...data, startsInPast: true },
    } as never);
    renderDialog();

    expect(
      await screen.findByText(/This time has already passed/),
    ).toBeTruthy();
  });

  it("closes without saving on Cancel", async () => {
    const onClose = vi.fn();
    renderDialog(onClose);
    await screen.findByLabelText("Title");
    expect(screen.queryByText(/This time has already passed/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onClose).toHaveBeenCalled();
    expect(createCalendarEventAction).not.toHaveBeenCalled();
  });
});

function renderDialog(onClose = vi.fn()) {
  return render(
    <SWRConfig
      value={{
        fetcher: async () => ({ connections: [] }),
        provider: () => new Map(),
      }}
    >
      <CreateEventDialog onClose={onClose} request={request} />
    </SWRConfig>,
  );
}
