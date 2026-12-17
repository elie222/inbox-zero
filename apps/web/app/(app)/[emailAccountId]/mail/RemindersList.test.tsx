// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toastError } from "@/components/Toast";
import { fetchWithAccount } from "@/utils/fetch";
import { RemindersList } from "./RemindersList";

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({
    emailAccountId: "account-1",
    provider: "microsoft",
    userEmail: "me@example.com",
  }),
}));
vi.mock("@/hooks/useThread", () => ({
  useThread: () => ({ data: undefined }),
}));
vi.mock("@/components/Toast", () => ({ toastError: vi.fn() }));
vi.mock("@/utils/fetch", () => ({ fetchWithAccount: vi.fn() }));
vi.mock("@/utils/user", () => ({ logOut: vi.fn() }));
vi.mock("@/env", () => ({ env: {} }));

const reminder = {
  id: "reminder-1",
  threadId: "thread-1",
  scheduledFor: "2026-12-18T08:00:00Z",
  status: "PENDING",
  mode: "regardless",
  messageId: "message-1",
  externalUrl: "https://outlook.office.com/mail/message-1",
  subject: "Quarterly numbers",
  from: "Anna <anna@example.com>",
};

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

describe("RemindersList", () => {
  it("opens an Outlook reminder the reader can't show in Outlook", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    renderList([{ threads: [reminder], nextOffset: null }]);

    fireEvent.click(
      await screen.findByRole("button", { name: "Open in email provider" }),
    );

    expect(open).toHaveBeenCalledWith(
      reminder.externalUrl,
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("removes the reminder the row shows, by its own id", async () => {
    vi.mocked(fetchWithAccount).mockResolvedValue(
      Response.json({ unsnoozedThreadIds: ["thread-1"] }),
    );
    renderList([{ threads: [reminder], nextOffset: null }]);

    fireEvent.click(
      await screen.findByRole("button", { name: "Remove reminder" }),
    );

    await waitFor(() => expect(fetchWithAccount).toHaveBeenCalled());
    const init = vi.mocked(fetchWithAccount).mock.calls[0]?.[0].init;
    expect(JSON.parse(String(init?.body))).toEqual({
      threadIds: ["thread-1"],
      ids: ["reminder-1"],
    });
    expect(toastError).not.toHaveBeenCalled();
  });

  it("reports a removal the server could not carry out", async () => {
    vi.mocked(fetchWithAccount).mockResolvedValue(
      Response.json({ unsnoozedThreadIds: [] }),
    );
    renderList([{ threads: [reminder], nextOffset: null }]);

    fireEvent.click(
      await screen.findByRole("button", { name: "Remove reminder" }),
    );

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith({
        description: "Couldn't remove the reminder",
      }),
    );
  });

  it("loads the next page of reminders on request", async () => {
    const fetcher = vi.fn(async ([url]: [string, string]) =>
      url.endsWith("offset=0")
        ? { threads: [reminder], nextOffset: 50 }
        : {
            threads: [
              {
                ...reminder,
                id: "reminder-2",
                threadId: "thread-2",
                subject: "Second page",
              },
            ],
            nextOffset: null,
          },
    );
    render(
      <SWRConfig value={{ provider: () => new Map(), fetcher }}>
        <RemindersList onOpen={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));

    expect(await screen.findByText("Second page")).toBeTruthy();
    expect(screen.getByText("Quarterly numbers")).toBeTruthy();
    const urls = fetcher.mock.calls.map(([key]) => key[0]);
    expect(urls[0]).toBe("/api/user/snoozed-threads?offset=0");
    expect(
      urls.filter((url) => url === "/api/user/snoozed-threads?offset=50"),
    ).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("lists a Someday reminder from a later page under its own heading", async () => {
    const fetcher = vi.fn(async ([url]: [string, string]) =>
      url.endsWith("offset=0")
        ? { threads: [reminder], nextOffset: 50 }
        : {
            threads: [
              {
                ...reminder,
                id: "reminder-someday",
                threadId: "thread-someday",
                scheduledFor: null,
                mode: "someday",
                subject: "Read some day",
              },
            ],
            nextOffset: null,
          },
    );
    render(
      <SWRConfig value={{ provider: () => new Map(), fetcher }}>
        <RemindersList onOpen={vi.fn()} />
      </SWRConfig>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));

    const someday = await screen.findByRole("list", { name: "Someday" });
    expect(someday.textContent).toContain("Read some day");
    expect(
      screen.getByRole("list", { name: "Reminders" }).textContent,
    ).toContain("Quarterly numbers");
  });

  describe("refresh", () => {
    afterEach(() => vi.useRealTimers());

    it("drops a reminder from the list once it comes due", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const due = { ...reminder, scheduledFor: inSeconds(1) };
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce({ threads: [due], nextOffset: null })
        .mockResolvedValue({ threads: [], nextOffset: null });
      renderWithFetcher(fetcher);
      await screen.findByText("Quarterly numbers");

      await act(() => vi.advanceTimersByTimeAsync(20_000));

      expect(fetcher).toHaveBeenCalledTimes(2);
      await waitFor(() =>
        expect(screen.queryByText("Quarterly numbers")).toBeNull(),
      );
    });

    it("refreshes when the window regains focus", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const later = { ...reminder, scheduledFor: inSeconds(86_400) };
      const fetcher = vi
        .fn()
        .mockResolvedValue({ threads: [later], nextOffset: null });
      renderWithFetcher(fetcher);
      await screen.findByText("Quarterly numbers");
      // SWR ignores focus events within a few seconds of the last refresh.
      await act(() => vi.advanceTimersByTimeAsync(6000));
      const before = fetcher.mock.calls.length;

      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });

      await waitFor(() =>
        expect(fetcher.mock.calls.length).toBeGreaterThan(before),
      );
    });
  });
});

function inSeconds(seconds: number) {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function renderWithFetcher(fetcher: (key: [string, string]) => unknown) {
  return render(
    <SWRConfig
      value={{ provider: () => new Map(), fetcher, dedupingInterval: 0 }}
    >
      <RemindersList onOpen={vi.fn()} />
    </SWRConfig>,
  );
}

function renderList(pages: unknown[]) {
  const fetcher = vi.fn();
  for (const page of pages) fetcher.mockResolvedValueOnce(page);
  fetcher.mockReturnValue(new Promise(() => {}));
  return render(
    <SWRConfig value={{ provider: () => new Map(), fetcher }}>
      <RemindersList onOpen={vi.fn()} />
    </SWRConfig>,
  );
}
