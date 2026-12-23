// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ThreadReader } from "@/app/(app)/[emailAccountId]/mail/ThreadReader";
import type { ThreadMessage } from "@/components/email-list/types";
import { hideSendingDraftMessages } from "@/hooks/useHiddenDraftMessageIds";

vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_SUPPORT_EMAIL: "support@example.com" },
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/app/(app)/[emailAccountId]/mail/ReaderToolbar", () => ({
  ReaderToolbar: ({ subject }: { subject: string }) => <h1>{subject}</h1>,
}));
vi.mock("@/components/email-list/EmailThread", () => ({
  EmailThread: ({
    renderToolbar,
    allowRemoteImages = true,
  }: {
    renderToolbar: () => ReactNode;
    allowRemoteImages?: boolean;
  }) => <div data-remote-images={allowRemoteImages}>{renderToolbar()}</div>,
}));
vi.mock("@/components/team-comments/PublisherDiscussion", () => ({
  PublisherDiscussion: () => null,
}));

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.stubGlobal("ResizeObserver", MockResizeObserver);
afterAll(() => vi.unstubAllGlobals());

describe("ThreadReader", () => {
  afterEach(cleanup);

  it("keeps remote images blocked for a conversation opened from chat", () => {
    const { container } = renderReader({
      messages: [createMessage("message-1", "Preview", ["INBOX"])],
      refetch: vi.fn(),
      localAvailability: {
        allowRemoteImages: false,
        missingBodyIds: new Set(),
        outgoing: [],
        sendOperationIds: new Map(),
        hasMore: false,
        loadingMore: false,
        loadMore: vi.fn(),
      },
    });
    expect(
      container.querySelector('[data-remote-images="false"]'),
    ).toBeTruthy();
  });

  it("warns when later messages exceed the desktop limit", () => {
    renderReader({
      messages: [createMessage("message-1", "Preview", ["INBOX"])],
      refetch: vi.fn(),
      localAvailability: {
        missingBodyIds: new Set(),
        outgoing: [],
        sendOperationIds: new Map(),
        hasMore: true,
        canLoadMore: false,
        loadingMore: false,
        loadMore: vi.fn(),
      },
    });
    expect(
      screen.queryByRole("button", { name: "Load older messages" }),
    ).toBeNull();
    expect(screen.getByText("This email history is incomplete.")).toBeTruthy();
  });

  it("explains a thread that failed to load and offers a retry", () => {
    const refetch = vi.fn();

    renderReader({
      error: {
        info: { error: "This conversation isn't available yet." },
        status: 404,
      },
      refetch,
    });

    expect(
      screen.getByText("This conversation isn't available yet."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the conversation mounted when a background refresh fails", () => {
    renderReader({
      messages: [createMessage("message-1", "Reply in progress", ["INBOX"])],
      error: { info: { error: "Temporary refresh failure" }, status: 503 },
      refetch: vi.fn(),
    });
    expect(
      screen.getByRole("heading", { name: "Reply in progress" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("titles the thread from its shown messages, not a draft hidden for a pending send", () => {
    const showDraftAgain = hideSendingDraftMessages("account-1", ["draft-1"]);
    try {
      renderReader({
        refetch: vi.fn(),
        messages: [
          createMessage("message-1", "Quarterly plan", ["INBOX"]),
          createMessage("draft-1", "Re: Quarterly plan", ["DRAFT"]),
        ],
      });

      expect(
        screen.getByRole("heading", { name: "Quarterly plan" }),
      ).toBeTruthy();
    } finally {
      showDraftAgain();
    }
  });
});

function renderReader({
  error,
  refetch,
  messages = [],
  localAvailability,
}: {
  localAvailability?: Parameters<typeof ThreadReader>[0]["localAvailability"];
  error?: Parameters<typeof ThreadReader>[0]["error"];
  refetch: () => void;
  messages?: ThreadMessage[];
}) {
  return render(
    <ThreadReader
      detailSelectionSettled
      enableMessageNavigation={false}
      error={error}
      labelHref={() => "/labels"}
      layout="split"
      loading={false}
      messages={messages}
      localAvailability={localAvailability}
      onSnooze={vi.fn()}
      onArchive={vi.fn()}
      isUnread={false}
      onMarkRead={vi.fn()}
      onMarkUnread={vi.fn()}
      onBackToInbox={vi.fn()}
      refetch={refetch}
      thread={null}
      threadId="thread-1"
      userLabels={{}}
    />,
  );
}

function createMessage(id: string, subject: string, labelIds: string[]) {
  return {
    id,
    threadId: "thread-1",
    labelIds,
    headers: { subject, from: "sender@example.com", date: "" },
  } as unknown as ThreadMessage;
}
