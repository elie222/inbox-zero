/** @vitest-environment jsdom */

import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cycleInstantReply,
  getInstantReplies,
} from "@/app/(app)/[emailAccountId]/mail/instant-reply-store";
import { InstantReplyBar } from "./InstantReplyBar";

(globalThis as { React?: typeof React }).React = React;

vi.mock("@/utils/actions/ai-compose", () => ({
  getReplySuggestionsAction: vi.fn(),
}));

afterEach(cleanup);

function renderBar(load: ReturnType<typeof vi.fn>, onUse = vi.fn()) {
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <InstantReplyBar
        emailAccountId="acc-1"
        threadId="thread-1"
        messageId="m1"
        onUse={onUse}
        load={load as never}
      />
    </SWRConfig>,
  );
  return { onUse };
}

describe("InstantReplyBar", () => {
  it("shows the suggestions and publishes them for the keys", async () => {
    const load = vi.fn(async () => ({
      data: {
        messageId: "m1",
        suggestions: ["Thursday works.", "Not this week.", "What time?"],
      },
    }));
    renderBar(load);

    expect(await screen.findByText("Thursday works.")).toBeTruthy();
    expect(load).toHaveBeenCalledWith("acc-1", { threadId: "thread-1" });
    expect(getInstantReplies("thread-1")?.suggestions).toHaveLength(3);
  });

  it("highlights the suggestion Tab picked", async () => {
    const load = vi.fn(async () => ({
      data: { messageId: "m1", suggestions: ["Yes", "No"] },
    }));
    renderBar(load);
    await screen.findByText("Yes");

    act(() => {
      cycleInstantReply("thread-1", 1);
      cycleInstantReply("thread-1", 1);
    });

    expect(
      screen.getByRole("button", { name: "No" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      screen.getByRole("button", { name: "Yes" }).getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("starts a reply to everyone when a suggestion is clicked", async () => {
    const load = vi.fn(async () => ({
      data: { messageId: "m1", suggestions: ["Yes", "No"] },
    }));
    const { onUse } = renderBar(load);

    fireEvent.click(await screen.findByRole("button", { name: "No" }));

    expect(onUse).toHaveBeenCalledWith("No", "replyAll");
  });

  it("stays away when there is nothing to suggest or AI is unavailable", async () => {
    const load = vi.fn(async () => ({ serverError: "No AI access" }));
    renderBar(load);

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("region", { name: "Instant Reply" })).toBeNull();
    expect(getInstantReplies("thread-1")).toBeNull();
  });

  it("removes its suggestions when it goes away", async () => {
    const load = vi.fn(async () => ({
      data: { messageId: "m1", suggestions: ["Yes"] },
    }));
    renderBar(load);
    await screen.findByText("Yes");

    cleanup();

    expect(getInstantReplies("thread-1")).toBeNull();
  });
});
