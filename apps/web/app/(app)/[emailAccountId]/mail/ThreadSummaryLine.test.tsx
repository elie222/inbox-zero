// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadMessage } from "@/components/email-list/types";
import { usePremium } from "@/hooks/usePremium";
import { summarizeThreadAction } from "@/utils/actions/thread-summary";
import {
  SUMMARY_LOADING_ROW_DELAY_MS,
  ThreadSummaryLine,
} from "./ThreadSummaryLine";

vi.mock("@/utils/actions/thread-summary", () => ({
  summarizeThreadAction: vi.fn(),
}));
vi.mock("@/hooks/usePremium", () => ({ usePremium: vi.fn() }));
vi.mock("@/components/Tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
}));

function message(id: string, extra: Partial<ThreadMessage> = {}) {
  return {
    id,
    threadId: "thread-1",
    textPlain: "Short note.",
    labelIds: [],
    ...extra,
  } as unknown as ThreadMessage;
}

const longThread = [message("m1"), message("m2"), message("m3")];

function renderLine(messages: ThreadMessage[], onHide?: () => void) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ThreadSummaryLine
        emailAccountId="acc-1"
        messages={messages}
        onHide={onHide}
      />
    </SWRConfig>,
  );
}

describe("ThreadSummaryLine", () => {
  beforeEach(() => {
    vi.mocked(usePremium).mockReturnValue({
      hasAiAccess: true,
      isLoading: false,
    } as ReturnType<typeof usePremium>);
    vi.mocked(summarizeThreadAction).mockResolvedValue({
      data: {
        status: "ready",
        summary: "You are asked to approve the budget by Friday.",
        lastMessageId: "m3",
        cached: false,
      },
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("asks for a summary of a long conversation on open and shows it", async () => {
    renderLine(longThread);

    expect(
      await screen.findByText("You are asked to approve the budget by Friday."),
    ).toBeTruthy();
    expect(summarizeThreadAction).toHaveBeenCalledWith("acc-1", {
      threadId: "thread-1",
      lastMessageId: "m3",
    });
  });

  it("shows the loading row only once the answer takes a moment", async () => {
    let resolve: (value: unknown) => void = () => {};
    vi.mocked(summarizeThreadAction).mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }) as never,
    );
    const { container } = renderLine(longThread);

    expect(container.textContent).toBe("");
    expect(await screen.findByText("Summarizing…")).toBeTruthy();

    resolve({
      data: {
        status: "ready",
        summary: "You are asked to approve the budget by Friday.",
        lastMessageId: "m3",
        cached: false,
      },
    });
    expect(
      await screen.findByText("You are asked to approve the budget by Friday."),
    ).toBeTruthy();
  });

  it("hides without a loading row when the server answers that the thread is short", async () => {
    vi.mocked(summarizeThreadAction).mockResolvedValue({
      data: { status: "skipped", reason: "short" },
    } as never);
    const { container } = renderLine(longThread);

    await vi.waitFor(() =>
      expect(summarizeThreadAction).toHaveBeenCalledOnce(),
    );
    await new Promise((done) =>
      setTimeout(done, SUMMARY_LOADING_ROW_DELAY_MS + 50),
    );
    expect(container.textContent).toBe("");
  });

  it("keys the summary on the newest received message, not a draft", async () => {
    renderLine([...longThread, message("draft", { labelIds: ["DRAFT"] })]);

    await screen.findByText("You are asked to approve the budget by Friday.");
    expect(summarizeThreadAction).toHaveBeenCalledWith("acc-1", {
      threadId: "thread-1",
      lastMessageId: "m3",
    });
  });

  it("summarizes a single long message", async () => {
    renderLine([message("m1", { textPlain: "word ".repeat(400) })]);

    await screen.findByText("You are asked to approve the budget by Friday.");
  });

  it("stays out of short conversations", () => {
    const { container } = renderLine([message("m1"), message("m2")]);

    expect(container.textContent).toBe("");
    expect(summarizeThreadAction).not.toHaveBeenCalled();
  });

  it("does not call the model for an account without AI access", () => {
    vi.mocked(usePremium).mockReturnValue({
      hasAiAccess: false,
      isLoading: false,
    } as ReturnType<typeof usePremium>);

    const { container } = renderLine(longThread);

    expect(container.textContent).toBe("");
    expect(summarizeThreadAction).not.toHaveBeenCalled();
  });

  it("shows nothing when the server skipped the thread or failed", async () => {
    vi.mocked(summarizeThreadAction).mockResolvedValue({
      serverError: "Please upgrade for AI access",
    } as never);

    const { container } = renderLine(longThread);

    await vi.waitFor(() => expect(container.textContent).toBe(""));
  });

  it("hides Auto Summarize from the line itself", async () => {
    const onHide = vi.fn();
    renderLine(longThread, onHide);

    await screen.findByText("You are asked to approve the budget by Friday.");
    fireEvent.click(
      screen.getByRole("button", { name: "Hide Auto Summarize" }),
    );

    expect(onHide).toHaveBeenCalledOnce();
  });
});
