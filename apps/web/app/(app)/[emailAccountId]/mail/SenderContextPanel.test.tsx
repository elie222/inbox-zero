// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SenderContextPanel } from "./SenderContextPanel";

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));

vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_SUPPORT_EMAIL: "support@example.com" },
}));

const recent = vi.hoisted(() => ({
  conversations: [] as Array<{
    threadId: string;
    subject: string | undefined;
    snippet: string;
    date: Date | null;
    messageCount: number;
  }>,
  isLoading: false,
  error: undefined as unknown,
  setOpenThread: vi.fn(),
  openThread: { "thread-id": "thread-1", "thread-account-id": null } as Record<
    string,
    string | null
  >,
}));
vi.mock("./use-sender-recent-conversations", () => ({
  useSenderRecentConversations: () => ({
    conversations: recent.conversations,
    isLoading: recent.isLoading,
    error: recent.error,
  }),
}));
vi.mock("nuqs", () => ({
  parseAsString: {},
  useQueryStates: () => [recent.openThread, recent.setOpenThread],
}));

afterEach(() => {
  cleanup();
  recent.conversations = [];
  recent.isLoading = false;
  recent.error = undefined;
  recent.setOpenThread.mockReset();
  recent.openThread = { "thread-id": "thread-1", "thread-account-id": null };
});

describe("SenderContextPanel", () => {
  it("explains why the context couldn't load", async () => {
    const cache = new Map();
    renderPanel(cache, () => Promise.reject(networkError()));

    expect(
      await screen.findByText(/Couldn't connect to Inbox Zero/),
    ).toBeTruthy();
  });

  it("retries on reopen without showing the previous failure", async () => {
    const cache = new Map();
    const { unmount } = renderPanel(cache, () =>
      Promise.reject(networkError()),
    );
    await screen.findByText("Couldn't load public context");
    unmount();

    renderPanel(cache, () => new Promise(() => {}));

    expect(screen.queryByText("Couldn't load public context")).toBeNull();
  });

  it("hides a failed retry's error while retrying again", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        status: "unavailable",
        reason: "research_failed",
      })
      .mockRejectedValueOnce(networkError())
      .mockReturnValue(new Promise(() => {}));
    renderPanel(new Map(), fetcher);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText("Couldn't load public context");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() =>
      expect(screen.queryByText("Couldn't load public context")).toBeNull(),
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["the request fails", () => Promise.reject(networkError())],
    [
      "the research fails",
      () =>
        Promise.resolve({ status: "unavailable", reason: "research_failed" }),
    ],
  ])("researches again from Try again when %s", async (_, firstAttempt) => {
    const fetcher = vi
      .fn()
      .mockImplementationOnce(firstAttempt)
      .mockResolvedValue({ status: "unavailable", reason: "not_found" });
    renderPanel(new Map(), fetcher);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(
      await screen.findByText(
        "No confident public professional profile was found.",
      ),
    ).toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("SenderContextPanel recent conversations", () => {
  const pending = () => new Promise(() => {});

  it("lists the latest conversations with the sender and opens one", () => {
    recent.conversations = [
      {
        threadId: "thread-2",
        subject: "Contract draft",
        snippet: "Here is the latest version",
        date: new Date(2026, 0, 5),
        messageCount: 3,
      },
      {
        threadId: "thread-3",
        subject: undefined,
        snippet: "",
        date: null,
        messageCount: 1,
      },
    ];
    renderPanel(new Map(), pending);

    expect(screen.getByText("Recent conversations")).toBeTruthy();
    expect(screen.getByText("Here is the latest version")).toBeTruthy();
    expect(screen.getByText("(no subject)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Contract draft/ }));

    expect(recent.setOpenThread).toHaveBeenCalledWith(
      { "thread-id": "thread-2", "thread-account-id": null },
      { history: "push" },
    );
  });

  it("keeps the account when opening from All accounts", () => {
    recent.openThread = {
      "thread-id": "thread-1",
      "thread-account-id": "account-1",
    };
    recent.conversations = [
      {
        threadId: "thread-2",
        subject: "Contract draft",
        snippet: "",
        date: null,
        messageCount: 1,
      },
    ];
    renderPanel(new Map(), pending);

    fireEvent.click(screen.getByRole("button", { name: /Contract draft/ }));

    expect(recent.setOpenThread).toHaveBeenCalledWith(
      { "thread-id": "thread-2", "thread-account-id": "account-1" },
      { history: "push" },
    );
  });

  it("says when there are no other conversations", () => {
    renderPanel(new Map(), pending);

    expect(
      screen.getByText("No other conversations with this sender."),
    ).toBeTruthy();
  });

  it("says when the conversations could not be loaded", () => {
    recent.error = new Error("offline");
    renderPanel(new Map(), pending);

    expect(
      screen.getByText("Couldn't load conversations with this sender."),
    ).toBeTruthy();
  });
});

function renderPanel(cache: Map<unknown, unknown>, fetcher: () => unknown) {
  return render(
    <SWRConfig value={{ fetcher, provider: () => cache, dedupingInterval: 0 }}>
      <SenderContextPanel
        messageId="message-1"
        onClose={() => {}}
        senderEmail="sender@example.com"
        senderName="Sender"
        variant="inline"
      />
    </SWRConfig>,
  );
}

function networkError() {
  const message =
    "Couldn't connect to Inbox Zero. Check your internet connection and try again.";
  return Object.assign(new Error(message), { info: { error: message } });
}
