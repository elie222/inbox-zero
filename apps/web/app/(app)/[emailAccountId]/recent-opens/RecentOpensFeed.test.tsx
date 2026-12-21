// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecentOpensFeed } from "./RecentOpensFeed";

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account-1" }),
}));
vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_SUPPORT_EMAIL: "support@example.com" },
}));
vi.mock(
  "@/app/(app)/[emailAccountId]/settings/SentMessageOpenTrackingSetting",
  () => ({
    SentMessageOpenTrackingSetting: () => <div>Read status toggle</div>,
  }),
);

afterEach(cleanup);

describe("RecentOpensFeed", () => {
  it("lists who opened which message, linking to the conversation", async () => {
    renderFeed({
      readStatusEnabled: true,
      opens: [
        {
          messageId: "message-1",
          threadId: "thread-1",
          subject: "Proposal",
          recipients:
            "Ada <ada@example.com>, Bo <bo@example.com>, cy@example.com",
          firstOpenedAt: "2026-01-10T09:00:00.000Z",
          lastOpenedAt: "2026-01-12T15:30:00.000Z",
          openCount: 3,
        },
        {
          messageId: "message-2",
          threadId: null,
          subject: null,
          recipients: null,
          firstOpenedAt: "2026-01-09T09:00:00.000Z",
          lastOpenedAt: "2026-01-09T09:00:00.000Z",
          openCount: 1,
        },
      ],
    });

    expect(await screen.findByText("Ada, Bo and 1 more")).toBeTruthy();
    expect(screen.getByText("Proposal")).toBeTruthy();
    expect(screen.getByText(/Opened 3 times/)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: /Proposal/ }).getAttribute("href"),
    ).toBe("/account-1/mail?type=sent&thread-id=thread-1");
    expect(screen.getByText("Unknown recipients")).toBeTruthy();
    expect(screen.getByText("(no subject)")).toBeTruthy();
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("offers to turn read statuses on while they are off", async () => {
    renderFeed({ readStatusEnabled: false, opens: [] });

    expect(await screen.findByText(/Read statuses are off/)).toBeTruthy();
    expect(screen.getByText("Read status toggle")).toBeTruthy();
  });

  it("says when nothing has been opened yet", async () => {
    renderFeed({ readStatusEnabled: true, opens: [] });

    expect(await screen.findByText(/No opens yet/)).toBeTruthy();
  });
});

function renderFeed(response: unknown) {
  return render(
    <SWRConfig
      value={{
        fetcher: async () => response,
        provider: () => new Map(),
        dedupingInterval: 0,
      }}
    >
      <RecentOpensFeed />
    </SWRConfig>,
  );
}
