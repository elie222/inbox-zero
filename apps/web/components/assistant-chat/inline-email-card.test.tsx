/** @vitest-environment jsdom */

import { rememberReplacedDraftMessage } from "@/utils/mail-engine/reply-drafts";
import React, { createElement, type MouseEvent, type ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InlineEmailCard,
  InlineEmailDetail,
  InlineEmailList,
} from "@/components/assistant-chat/inline-email-card";
import { EmailAttachments } from "@/components/email-list/EmailAttachments";
import type { ThreadMessage } from "@/components/email-list/types";
import {
  OpenedConversationAttachments,
  useAttachmentDownloads,
} from "@/components/email-list/OpenedConversationAttachments";
import { useChatThread } from "@/components/assistant-chat/use-chat-thread";
import { fetchAttachment, saveBlob } from "@/utils/attachments/download";
import { toastError } from "@/components/Toast";
import { getEmailUrlForMessage } from "@/utils/url";
import { createStore, Provider as JotaiProvider } from "jotai";
import { mailPreviewAtom, mailScreenMountedAtom } from "@/store/mail-preview";

(globalThis as { React?: typeof React }).React = React;

const mockUseAccount = vi.fn();
const mockUseEmailLookup = vi.fn();
const mockUseKnownThreadIds = vi.fn();
const mockArchiveThreadAction = vi.fn();
const mockMarkReadThreadAction = vi.fn();
const mockUseSWR = vi.fn();
const mockLocalThread = vi.fn();
const mockMembership = vi.fn();
vi.mock("@/hooks/useThread", () => ({
  useThread: () => ({ deletionSession: "session-1", ...mockLocalThread() }),
  useConversationMembership: (
    _account: string,
    _id: string,
    ids?: Set<string>,
  ) => {
    const data = ids?.size ? mockMembership(ids) : undefined;
    if (data === null) return { status: "unavailable" };
    return data ? { status: "ready", data } : { status: "pending" };
  },
}));
const mockQueueAction = vi.fn();

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => mockUseAccount(),
}));

vi.mock("@/components/assistant-chat/email-lookup-context", () => ({
  useEmailLookup: () => mockUseEmailLookup(),
  useKnownThreadIds: () => mockUseKnownThreadIds(),
}));

vi.mock("@/components/assistant-chat/inline-email-action-context", () => ({
  useInlineEmailActionContext: () => ({
    queueAction: (...args: unknown[]) => mockQueueAction(...args),
  }),
}));

vi.mock("@/utils/actions/mail", () => ({
  archiveThreadAction: (...args: unknown[]) => mockArchiveThreadAction(...args),
  markReadThreadAction: (...args: unknown[]) =>
    mockMarkReadThreadAction(...args),
}));

vi.mock("@/components/Toast", () => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@/components/Tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: ReactNode;
    onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
    disabled?: boolean;
  }) =>
    createElement(
      "button",
      { type: "button", onClick, disabled },
      children || "icon-button",
    ),
}));

vi.mock("swr", () => ({
  default: (...args: unknown[]) => mockUseSWR(...args),
}));

vi.mock("@/components/email-list/EmailDetails", () => ({
  EmailDetails: ({
    message,
  }: {
    message: { headers?: { from?: string; to?: string } };
  }) => (
    <div>
      {message.headers?.from ? (
        <>
          <span>From:</span>
          <span>{message.headers.from}</span>
        </>
      ) : null}
      {message.headers?.to ? (
        <>
          <span>To:</span>
          <span>{message.headers.to}</span>
        </>
      ) : null}
    </div>
  ),
}));

vi.mock("@/components/email-list/EmailContents", () => ({
  HtmlEmail: ({
    html,
    allowRemoteImages = true,
  }: {
    html: string;
    allowRemoteImages?: boolean;
  }) => (
    <iframe
      title="Email content preview"
      srcDoc={html}
      data-remote-images={allowRemoteImages}
    />
  ),
  PlainEmail: ({ text }: { text: string }) => <pre>{text}</pre>,
}));

vi.mock("@/utils/attachments/download-queue", () => ({
  queueAttachmentDownload: ({
    download,
    signal,
  }: {
    download: (signal: AbortSignal) => Promise<unknown>;
    signal: AbortSignal;
  }) => download(signal),
}));

vi.mock("@/utils/attachments/download", () => ({
  getAttachmentUrl: () => "/file",
  fetchAttachment: vi.fn(),
  saveBlob: vi.fn(),
}));

afterEach(() => {
  cleanup();
});

describe("InlineEmailCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLocalThread.mockReturnValue({});
    mockUseKnownThreadIds.mockReturnValue(null);

    mockUseAccount.mockReturnValue({
      emailAccountId: "account-1",
      provider: "google",
      userEmail: "user@example.com",
    });

    mockUseEmailLookup.mockReturnValue(
      new Map([
        [
          "19cdca06580b38e9",
          {
            messageId: "msg-1",
            from: "Sender One",
            subject: "Subject One",
            snippet: "Snippet One",
            date: "2026-03-11T10:00:00.000Z",
            isUnread: true,
          },
        ],
        [
          "thread-1",
          {
            messageId: "msg-thread-1",
            from: "Sender Two",
            subject: "Subject Two",
            snippet: "Snippet Two",
            date: "2026-03-11T11:00:00.000Z",
            isUnread: false,
          },
        ],
        [
          "outlook-thread-1",
          {
            messageId: "outlook-message-1",
            from: "Outlook Sender",
            subject: "Outlook Subject",
            snippet: "Outlook Snippet",
            date: "2026-03-11T12:30:00.000Z",
            isUnread: false,
            externalUrl:
              "https://outlook.office.com/mail/deeplink/read/outlook-message-1?ispopout=0",
          },
        ],
        [
          "thread-2",
          {
            messageId: "msg-thread-2",
            from: "Sender Three",
            subject: "Subject Three",
            snippet: "Snippet Three",
            date: "2026-03-11T12:00:00.000Z",
            isUnread: false,
          },
        ],
      ]),
    );

    mockArchiveThreadAction.mockResolvedValue({});
    mockMarkReadThreadAction.mockResolvedValue({});
    mockQueueAction.mockReset();
    mockUseSWR.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
    });
  });

  it("normalizes legacy prefixed ids for the email link and archive action", async () => {
    render(
      createElement(
        InlineEmailCard,
        { id: "user-content-19cdca06580b38e9" },
        "Follow up",
      ),
    );

    openMoreActions();

    expect(
      screen
        .getByRole("menuitem", { name: "Open in email" })
        .getAttribute("href"),
    ).toBe(
      getEmailUrlForMessage(
        "msg-1",
        "19cdca06580b38e9",
        "user@example.com",
        "google",
      ),
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }));

    await waitFor(() => {
      expect(mockArchiveThreadAction).toHaveBeenCalledWith("account-1", {
        threadId: "19cdca06580b38e9",
      });
    });

    expect(mockQueueAction).toHaveBeenCalledWith("archive_threads", [
      "19cdca06580b38e9",
    ]);
  });

  it("uses the provider URL for Outlook open-in-email links", () => {
    mockUseAccount.mockReturnValue({
      emailAccountId: "account-1",
      provider: "microsoft",
      userEmail: "user@example.com",
    });

    render(
      <InlineEmailCard threadid="outlook-thread-1">
        Outlook message
      </InlineEmailCard>,
    );

    openMoreActions();

    expect(
      screen
        .getByRole("menuitem", { name: "Open in email" })
        .getAttribute("href"),
    ).toBe(
      "https://outlook.office.com/mail/deeplink/read/outlook-message-1?ispopout=0",
    );
  });

  it("does not show an Outlook open-in-email link without a provider URL", () => {
    mockUseAccount.mockReturnValue({
      emailAccountId: "account-1",
      provider: "microsoft",
      userEmail: "user@example.com",
    });

    render(
      <InlineEmailCard threadid="thread-1">Outlook message</InlineEmailCard>,
    );

    openMoreActions();

    expect(
      screen.queryByRole("menuitem", { name: "Open in email" }),
    ).toBeNull();
  });

  it("does not start sync or fetch bodies when streamed details change thread", () => {
    const { rerender } = render(<InlineEmailDetail threadid="thread-1" />);
    expect(mockLocalThread).not.toHaveBeenCalled();
    expect(mockUseSWR).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button"));
    expect(mockLocalThread).toHaveBeenCalled();
    mockUseSWR.mockClear();
    mockLocalThread.mockClear();
    rerender(<InlineEmailDetail threadid="thread-2" />);
    expect(mockLocalThread).not.toHaveBeenCalled();
    expect(mockUseSWR).not.toHaveBeenCalled();
  });

  it("requires older messages as well as the latest reply before opening the reader", () => {
    const data = {
      thread: { id: "thread-1", messages: [{ id: "a" }, { id: "b" }] },
    };
    mockUseSWR.mockReturnValue({ data });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.canOpenInReader).toBe(false);
    const requestSync = vi.fn();
    mockLocalThread.mockReturnValue({
      localAvailability: { requestSync },
      data: { thread: { messages: [{ id: "b" }] } },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(false);
    expect(result.current).not.toHaveProperty("syncReader");
    const retryBody = vi.fn();
    mockLocalThread.mockReturnValue({
      data,
      localAvailability: {
        requestSync,
        retryBody,
        missingBodyIds: new Set(["b"]),
      },
    });
    rerender();
    mockUseSWR.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [
            { id: "a" },
            { id: "b", textHtml: "<p>Readable reply</p>" },
          ],
        },
      },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(true);

    mockLocalThread.mockReturnValue({
      data,
      localAvailability: { missingBodyIds: new Set() },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(true);
  });

  it("allows the reader to order messages with equal timestamps differently", () => {
    const messages = ["a", "b"].map((id) => ({
      id,
      date: "2026-01-01T00:00:00Z",
    }));
    mockUseSWR.mockReturnValue({ data: { thread: { messages } } });
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [...messages].reverse() } },
    });
    const { result } = renderHook(() => useChatThread({ id: "thread-1" }));
    expect(result.current.canOpenInReader).toBe(true);
  });

  it("limits automatic refreshes during bursts but leaves manual refresh available", () => {
    vi.useFakeTimers();
    try {
      const mutate = vi.fn();
      const messages = [{ id: "a" }];
      mockUseSWR.mockReturnValue({ data: { thread: { messages } }, mutate });
      mockLocalThread.mockReturnValue({ data: { thread: { messages } } });
      const { result, rerender, unmount } = renderHook(() =>
        useChatThread({ id: "thread-1" }),
      );
      const replies: { id: string }[] = [];
      function reply(id: string) {
        replies.push({ id });
        mockLocalThread.mockReturnValue({
          data: { thread: { messages: [...messages, ...replies] } },
        });
        rerender();
      }
      reply("b");
      vi.advanceTimersByTime(1000);
      reply("c");
      reply("d");
      expect(mutate).toHaveBeenCalledTimes(1);
      result.current.mutate();
      expect(mutate).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(29_000);
      expect(mutate).toHaveBeenCalledTimes(3);
      reply("e");
      unmount();
      vi.advanceTimersByTime(30_000);
      expect(mutate).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a confirmed deletion hidden across provider reads until sync restores it", async () => {
    const data = {
      thread: {
        id: "thread-1",
        messages: [{ id: "a", textPlain: "Restored" }],
      },
    };
    const mutate = vi.fn();
    mockUseSWR.mockReturnValue({ data, mutate });
    mockLocalThread.mockReturnValue({ data });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    vi.stubGlobal("fetch", async () => Response.json(data));
    try {
      const pending = mockUseSWR.mock.lastCall?.[1].fetcher();
      mockLocalThread.mockReturnValue({
        data: { thread: { id: "thread-1", messages: [] } },
        localAvailability: { deletedMessageIds: ["a"] },
      });
      rerender();
      mockUseSWR.mockReturnValue({ data: await pending, mutate });
      rerender();
      expect(result.current.data?.thread.messages).toEqual([]);
      expect(result.current.canRetryHistory).toBe(true);
      const fresh = await mockUseSWR.mock.lastCall?.[1].fetcher();
      mockUseSWR.mockReturnValue({ data: fresh, mutate });
      rerender();
      expect(result.current.data?.thread.messages).toEqual([]);
      expect(result.current.incomplete).toBe(true);
      expect(result.current.canOpenInReader).toBe(false);
      mockLocalThread.mockReturnValue({ data });
      rerender();
      expect(result.current.data?.thread.messages).toEqual(
        data.thread.messages,
      );
      expect(result.current.incomplete).toBe(false);
      expect(result.current.canOpenInReader).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers retry when a local deletion hides the whole cached thread", () => {
    const mutate = vi.fn();
    const requestSync = vi.fn();
    mockUseSWR.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [{ id: "a", textPlain: "Deleted" }],
        },
      },
      mutate,
    });
    mockLocalThread.mockReturnValue({
      data: { thread: { id: "thread-1", messages: [] } },
      localAvailability: { deletedMessageIds: ["a"], requestSync },
    });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(screen.queryByText("Deleted")).toBeNull();
    expect(screen.getByText("This email history is incomplete.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(requestSync).toHaveBeenCalledTimes(1);
  });

  it("reconciles a deletion once while retrying only the missing local body", async () => {
    const requestSync = vi.fn();
    const retryBody = vi.fn();
    const mutate = vi.fn();
    mockUseSWR.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [{ id: "deleted" }, { id: "cached" }],
        },
      },
      mutate,
    });
    mockLocalThread.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [{ id: "cached" }, { id: "missing" }],
        },
      },
      localAvailability: {
        deletedMessageIds: ["deleted"],
        missingBodyIds: new Set(["cached", "missing"]),
        requestSync,
        retryBody,
      },
    });
    const { result } = renderHook(() => useChatThread({ id: "thread-1" }));
    await result.current.mutate();
    expect(mutate).toHaveBeenCalledOnce();
    expect(requestSync).toHaveBeenCalledOnce();
    expect(retryBody).toHaveBeenCalledExactlyOnceWith("missing");
  });

  it("hides a confirmed deletion during failed refresh without dropping unsynced history", () => {
    const messages = ["provider-only", "deleted", "last"].map((id) => ({ id }));
    const mutate = vi.fn();
    const data = { thread: { id: "thread-1", messages } };
    mockUseSWR.mockReturnValue({ data, mutate });
    mockLocalThread.mockReturnValue({
      data: { thread: { id: "thread-1", messages: messages.slice(1) } },
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    mockLocalThread.mockReturnValue({
      data: { thread: { id: "thread-1", messages: messages.slice(2) } },
      localAvailability: { deletedMessageIds: ["deleted"] },
    });
    rerender();
    expect(mutate).toHaveBeenCalledTimes(1);
    mockUseSWR.mockReturnValue({ data, mutate, error: new Error("Offline") });
    rerender();
    expect(result.current.data?.thread.messages.map((m) => m.id)).toEqual([
      "provider-only",
      "last",
    ]);
    expect(result.current.incomplete).toBe(true);
  });

  it("refreshes a tied reply synced during a failed read without treating it as provider-confirmed", () => {
    const date = "2026-01-01";
    const a = { id: "a", date };
    const b = { id: "b", date };
    const c = { id: "ab", date };
    const data = { thread: { messages: [a, b] } };
    const mutate = vi.fn();
    mockUseSWR.mockReturnValue({ data, mutate, error: new Error("Offline") });
    mockLocalThread.mockReturnValue({ data });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [a, c, b] } },
    });
    rerender();
    mockUseSWR.mockReturnValue({ data, mutate });
    rerender();
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(result.current.data?.thread.messages).toEqual([a, c, b]);
    expect(result.current.incomplete).toBe(true);
    mockUseSWR.mockReturnValue({
      data: { thread: { messages: [a, c, b] } },
      mutate,
    });
    rerender();
    expect(result.current.incomplete).toBe(false);
  });

  it("revalidates once when sync removes the newest reply", () => {
    const mutate = vi.fn();
    const data = { thread: { messages: [{ id: "a" }, { id: "b" }] } };
    mockUseSWR.mockReturnValue({ data, mutate });
    mockLocalThread.mockReturnValue({ data });
    const { rerender } = renderHook(() => useChatThread({ id: "thread-1" }));
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [{ id: "a" }] } },
    });
    rerender();
    rerender();
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("keeps merged replies when a new local page starts while offline", () => {
    const cached = [{ id: "a" }, { id: "b" }];
    const page = [{ id: "b" }, { id: "c" }];
    mockUseSWR.mockReturnValue({
      data: { thread: { messages: cached } },
      error: new Error("Offline"),
      mutate: vi.fn(),
    });
    const data = { thread: { messages: page } };
    mockLocalThread.mockReturnValue({ data });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    const expected = [...cached, { id: "c" }];
    expect(result.current.data?.thread.messages).toEqual(expected);
    mockLocalThread.mockReturnValue({
      data,
      localAvailability: {
        hasMore: true,
        recentNonDraftMessageIds: ["d", "c", "b", "a"],
        missingBodyIds: new Set(),
      },
    });
    rerender();
    expect(result.current.data?.thread.messages).toEqual(expected);
    expect(result.current.incomplete).toBe(true);
    expect(result.current.canOpenInReader).toBe(true);
  });

  it.each([
    { isLoading: true },
    { data: { thread: { messages: [] } } },
    { error: new Error("Offline") },
  ])("shows local mail and pending bodies without a usable provider response (%#)", (response) => {
    const local = { thread: { messages: [{ id: "a" }] } };
    mockLocalThread.mockReturnValue({
      data: local,
      localAvailability: { missingBodyIds: new Set(["a"]) },
    });
    mockUseSWR.mockReturnValue(response);
    const { result } = renderHook(() => useChatThread({ id: "thread-1" }));
    expect(result.current.data).toBe(local);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.incomplete).toBe(true);
    expect(result.current.canOpenInReader).toBe(true);
    expect(result.current.missingBodyIds).toEqual(new Set(["a"]));
  });

  it("merges tied local replies before the cached tail without hiding provider bodies", () => {
    const date = "2026-01-01T00:00:00Z";
    const first = { id: "z", date: "2025-12-31T00:00:00Z" };
    const last = { id: "b", date, textPlain: "Provider body" };
    const reply = { id: "A", date };
    const data = { thread: { messages: [first, last] } };
    mockUseSWR.mockReturnValue({ data, error: new Error("Offline") });
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [reply, { id: "b", date }] } },
      localAvailability: { missingBodyIds: new Set(["A", "b"]) },
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.data?.thread.messages).toEqual([first, reply, last]);
    expect(result.current.missingBodyIds).toEqual(new Set(["A"]));
    mockLocalThread.mockReturnValue({ data });
    rerender();
    expect(result.current.data).toBe(data);
  });

  it("keeps provider text readable while retrying just the failed local download", () => {
    const retry = vi.fn();
    const mutate = vi.fn();
    const data = {
      thread: {
        id: "thread-1",
        messages: [{ id: "a", textPlain: "Readable reply" }],
      },
    };
    mockLocalThread.mockReturnValue({
      data,
      localAvailability: {
        missingBodyIds: new Set(["a"]),
        failedBodyRetries: new Map([["a", retry]]),
      },
    });
    mockUseSWR.mockReturnValue({ data, mutate });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(screen.getByText("Readable reply")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getByText("Readable reply")).toBeTruthy();
  });

  it("shows the saved snippet and retries an unavailable body without reopening the card", () => {
    const retry = vi.fn();
    const readHistory = vi.fn();
    const requestSync = vi.fn();
    const hydrate = vi.fn();
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [{ id: "a", snippet: "Saved snippet" }] } },
      mutate: hydrate,
      localAvailability: {
        missingBodyIds: new Set(["a"]),
        retryBody: retry,
        requestSync,
      },
    });
    mockUseSWR.mockReturnValue({
      error: new Error("Offline"),
      mutate: readHistory,
    });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(screen.getByText("Saved snippet")).toBeTruthy();
    const retries = screen.getAllByRole("button", { name: "Retry" });
    expect(retries).toHaveLength(2);
    fireEvent.click(retries[0]);
    expect(readHistory).toHaveBeenCalledOnce();
    expect(requestSync).toHaveBeenCalledOnce();
    expect(hydrate).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledExactlyOnceWith("a");
    retry.mockClear();
    fireEvent.click(retries[1]);
    expect(retry).toHaveBeenCalledWith("a");
    expect(requestSync).toHaveBeenCalledOnce();
  });

  it.each([
    "2026-01-01",
    "2026-01-02",
  ])("does not restore a local message removed by the next complete read (%s)", async (date) => {
    const first = { id: "a", date: "2026-01-01" };
    const reply = { id: "b", date };
    const data = { thread: { id: "thread-1", messages: [first, reply] } };
    mockLocalThread.mockReturnValue({ data });
    mockUseSWR.mockReturnValue({ data, mutate: vi.fn() });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ thread: { id: "thread-1", messages: [first] } }),
      ),
    );
    try {
      const response = await mockUseSWR.mock.lastCall?.[1].fetcher();
      mockUseSWR.mockReturnValue({ data: response, mutate: vi.fn() });
      rerender();
      expect(result.current.data?.thread.messages).toEqual([first]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps provider removals across a round trip to another thread", async () => {
    const first = { id: "a" };
    const local = {
      thread: { id: "one", messages: [first, { id: "removed" }] },
    };
    const other = { thread: { id: "two", messages: [{ id: "other" }] } };
    const mutate = vi.fn();
    mockLocalThread.mockReturnValue({ data: local });
    mockUseSWR.mockReturnValue({ data: local, mutate });
    const { result, rerender } = renderHook(
      (id: string) => useChatThread({ id }),
      { initialProps: "one" },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ thread: { id: "one", messages: [first] } }),
      ),
    );
    try {
      const fetchOne = mockUseSWR.mock.lastCall?.[1].fetcher;
      const cached = await fetchOne();
      mockUseSWR.mockReturnValue({ data: cached, mutate });
      rerender("one");
      mockLocalThread.mockReturnValue({ data: other });
      mockUseSWR.mockReturnValue({ data: other, mutate });
      rerender("two");
      const fresh = await fetchOne();
      mockLocalThread.mockReturnValue({ data: local });
      mockUseSWR.mockReturnValue({ data: fresh, mutate });
      rerender("one");
      expect(result.current.data?.thread.messages).toEqual([first]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not treat a reply synced during a provider read as deleted", async () => {
    const first = { id: "a", date: "2026-01-01" };
    const reply = { id: "b", date: first.date };
    const data = { thread: { id: "thread-1", messages: [first] } };
    const mutate = vi.fn();
    mockLocalThread.mockReturnValue({ data });
    mockUseSWR.mockReturnValue({ data, mutate });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    const request = Promise.withResolvers<Response>();
    vi.stubGlobal("fetch", () => request.promise);
    try {
      const pending = mockUseSWR.mock.lastCall?.[1].fetcher();
      mockLocalThread.mockReturnValue({
        data: { thread: { id: "thread-1", messages: [first, reply] } },
      });
      rerender();
      request.resolve(Response.json(data));
      mockUseSWR.mockReturnValue({ data: await pending, mutate });
      rerender();
      expect(result.current.data?.thread.messages).toEqual([first, reply]);
      expect(result.current.incomplete).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows an unconfirmed tied reply without a second read on mount", () => {
    const first = { id: "a", date: "2026-01-01" };
    const reply = { id: "b", date: first.date };
    const mutate = vi.fn();
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [first, reply] } },
    });
    mockUseSWR.mockReturnValue({ isLoading: true, mutate });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    mockUseSWR.mockReturnValue({
      data: { thread: { messages: [first] } },
      mutate,
    });
    rerender();
    rerender();
    expect(result.current.data?.thread.messages).toEqual([first, reply]);
    expect(result.current.incomplete).toBe(true);
    expect(mutate).not.toHaveBeenCalled();
  });

  it("keeps a local reply across lagging reads until the provider catches up", async () => {
    const first = { id: "a", date: "2026-01-01" };
    const reply = { id: "b", date: "2026-01-02" };
    const data = { thread: { id: "thread-1", messages: [first] } };
    const synced = { thread: { id: "thread-1", messages: [first, reply] } };
    const mutate = vi.fn();
    mockLocalThread.mockReturnValue({});
    mockUseSWR.mockReturnValue({ data, mutate });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    mockLocalThread.mockReturnValue({ data: synced });
    rerender();
    expect(mutate).not.toHaveBeenCalled();
    vi.stubGlobal("fetch", async () => Response.json(data));
    try {
      const response = await mockUseSWR.mock.lastCall?.[1].fetcher();
      mockUseSWR.mockReturnValue({ data: response, mutate });
      rerender();
      expect(result.current.data?.thread.messages).toEqual([first, reply]);
      expect(result.current.incomplete).toBe(true);
      mockUseSWR.mockReturnValue({ data: synced, mutate });
      rerender();
      expect(result.current.incomplete).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps an unconfirmed reply when a later message is already readable", () => {
    const first = { id: "a", date: "2026-01-01" };
    const reply = { id: "b", date: "2026-01-02" };
    const last = { id: "c", date: "2026-01-03" };
    const mutate = vi.fn();
    mockUseSWR.mockReturnValue({
      data: { thread: { messages: [first, last] } },
      mutate,
    });
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [first, reply, last] } },
    });
    const { result } = renderHook(() => useChatThread({ id: "thread-1" }));
    expect(result.current.data?.thread.messages).toEqual([first, reply, last]);
    expect(result.current.incomplete).toBe(true);
    expect(mutate).not.toHaveBeenCalled();
  });

  it("offers manual retry for an unconfirmed local reply", () => {
    const mutate = vi.fn();
    const first = { id: "a", textPlain: "First" };
    mockUseSWR.mockReturnValue({
      data: { thread: { messages: [first] } },
      mutate,
    });
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [first, { id: "b", textPlain: "Recent" }] } },
    });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("keeps a fresher synced reply after a stale provider success", () => {
    const first = { id: "a", date: "2026-01-01" };
    const reply = { id: "b", date: "2026-01-02" };
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [first, reply] } },
    });
    mockUseSWR.mockReturnValue({ isLoading: true });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    mockUseSWR.mockReturnValue({
      data: { thread: { messages: [first] } },
      mutate: vi.fn(),
    });
    rerender();
    expect(result.current.data?.thread.messages).toEqual([first, reply]);
    expect(result.current.incomplete).toBe(true);
  });

  it("can open a draft-only local thread before and after an empty provider result", () => {
    const data = { thread: { messages: [] } };
    mockLocalThread.mockReturnValue({
      data,
      localAvailability: { hasMessages: true },
    });
    mockUseSWR.mockReturnValue({ isLoading: true });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.canOpenInReader).toBe(true);
    mockUseSWR.mockReturnValue({ data });
    rerender();
    expect(result.current.canOpenInReader).toBe(true);
  });

  it("retries a first read failure without a cached or synced thread", () => {
    const mutate = vi.fn();
    mockUseSWR.mockReturnValue({ error: new Error("Offline"), mutate });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("refreshes a restored synced ID even when the last provider snapshot omitted it", () => {
    const a = { id: "a" };
    const b = { id: "b" };
    const mutate = vi.fn();
    const local = { thread: { messages: [a, b] } };
    const data = { thread: { messages: [a] }, absentIds: ["b"] };
    mockUseSWR.mockReturnValue({ data, mutate });
    mockLocalThread.mockReturnValue({ data: local });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    mockLocalThread.mockReturnValue({ data: { thread: { messages: [a] } } });
    rerender();
    expect(mutate).not.toHaveBeenCalled();
    mockLocalThread.mockReturnValue({ data: local });
    rerender();
    rerender();
    expect(mutate).toHaveBeenCalledTimes(1);
    mockUseSWR.mockReturnValue({ data: local, mutate });
    rerender();
    expect(result.current.data?.thread.messages).toEqual([a, b]);
  });

  it("preserves the mailbox error for both the overlay and inline card", () => {
    const message = "Couldn't open this conversation.";
    mockLocalThread.mockReturnValue({
      deletionSession: undefined,
      error: { error: message, info: { error: message } },
    });
    mockUseSWR.mockReturnValue({});
    const { result } = renderHook(() => useChatThread({ id: "thread-1" }));
    expect(result.current.error?.message).toBe(message);
    expect(result.current.error?.info?.error).toBe(message);
    expect(result.current.canRetryHistory).toBe(true);
  });

  it("waits for deletion evidence before revealing cached provider bodies", () => {
    const messages = [{ id: "deleted" }, { id: "outside" }];
    const data = { thread: { id: "thread-1", messages } };
    mockLocalThread.mockReturnValue({
      isLoading: true,
      deletionSession: undefined,
    });
    mockUseSWR.mockReturnValue({ data });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(true);
    const local = { thread: { id: "thread-1", messages: [] } };
    mockLocalThread.mockReturnValue({
      data: local,
      localAvailability: { unscopedDeletionIds: ["deleted"] },
    });
    rerender();
    expect(result.current.data?.thread.messages).toEqual([messages[1]]);
    mockLocalThread.mockReturnValue({
      data: local,
      deletionSession: undefined,
    });
    rerender();
    expect(result.current.data?.thread.messages).toEqual([]);
  });

  it.each([
    "legacy",
    "unavailable",
  ])("reads fresh mail and retries when the mailbox is %s", async (mode) => {
    const data = { thread: { id: "thread-1", messages: [{ id: "outside" }] } };
    mockLocalThread.mockReturnValue({
      deletionSession: undefined,
      allowProviderFallback: true,
      isLoading: mode === "unavailable",
      data:
        mode === "legacy"
          ? { thread: { id: "thread-1", messages: [] } }
          : undefined,
    });
    const mutate = vi.fn();
    mockUseSWR.mockReturnValue({ mutate, error: new Error("Offline") });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(mockUseSWR.mock.lastCall?.[0]).toBeTruthy();
    expect(result.current.canRetryHistory).toBe(true);
    await result.current.mutate();
    expect(mutate).toHaveBeenCalledOnce();
    vi.stubGlobal("fetch", async () => Response.json(data));
    try {
      const fresh = await mockUseSWR.mock.lastCall?.[1].fetcher();
      mockUseSWR.mockReturnValue({ data: fresh, mutate });
      rerender();
      expect(result.current.data?.thread.messages).toEqual(
        data.thread.messages,
      );
      expect(result.current.canOpenInReader).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps provider removals while a recovered store still contains the deleted reply", async () => {
    const first = { id: "first" };
    const local = {
      thread: { id: "thread-1", messages: [first, { id: "deleted" }] },
    };
    const mutate = vi.fn();
    mockLocalThread.mockReturnValue({ data: local });
    mockUseSWR.mockReturnValue({ data: local, mutate });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    vi.stubGlobal("fetch", async () =>
      Response.json({ thread: { id: "thread-1", messages: [first] } }),
    );
    try {
      const read = async () => {
        const data = await mockUseSWR.mock.lastCall?.[1].fetcher();
        mockUseSWR.mockReturnValue({ data, mutate });
        rerender();
        expect(result.current.data?.thread.messages).toEqual([first]);
        expect(result.current.canOpenInReader).toBe(false);
      };
      await read();
      mockLocalThread.mockReturnValue({
        data: local,
        deletionSession: "session-2",
      });
      mockUseSWR.mockReturnValue({ isLoading: true, mutate });
      rerender();
      expect(result.current.data?.thread.messages).toEqual([first]);
      expect(result.current.canOpenInReader).toBe(false);
      await read();
      mockLocalThread.mockReturnValue({
        data: { thread: { id: "thread-1", messages: [first] } },
        deletionSession: "session-2",
      });
      rerender();
      expect(result.current.canOpenInReader).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows a locally restored reply after recovery while provider reads fail", () => {
    const first = { id: "first" };
    const local = {
      thread: { id: "thread-1", messages: [first, { id: "b" }] },
    };
    const single = { thread: { id: "thread-1", messages: [first] } };
    const mutate = vi.fn();
    mockLocalThread.mockReturnValue({ data: local });
    mockUseSWR.mockReturnValue({
      data: { ...single, absentIds: ["b"] },
      mutate,
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    mockUseSWR.mockReturnValue({ error: new Error("offline"), mutate });
    const recovered = { data: local, deletionSession: "new" };
    mockLocalThread.mockReturnValue(recovered);
    rerender();
    expect(result.current.data?.thread.messages).toEqual([first]);
    mockLocalThread.mockReturnValue({ ...recovered, data: single });
    rerender();
    mockLocalThread.mockReturnValue(recovered);
    rerender();
    expect(result.current.data?.thread.messages).toEqual(local.thread.messages);
    expect(result.current.incomplete).toBe(true);
  });

  it("blocks reader handoff while a removed reply is still a local draft", () => {
    const thread = { id: "thread-1", messages: [{ id: "first" }] };
    mockUseSWR.mockReturnValue({ data: { thread, absentIds: ["removed"] } });
    const local = { data: { thread } };
    mockLocalThread.mockReturnValue({
      ...local,
      localAvailability: { draftIds: ["removed"] },
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: thread.id }),
    );
    expect(result.current.canOpenInReader).toBe(false);
    mockLocalThread.mockReturnValue({
      ...local,
      localAvailability: { draftIds: ["another"] },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(true);
  });

  it("checks removed replies outside the loaded reader page before handoff", () => {
    const thread = { id: "thread-1", messages: [{ id: "first" }] };
    mockUseSWR.mockReturnValue({ data: { thread, absentIds: ["removed"] } });
    mockLocalThread.mockReturnValue({
      data: { thread },
      localAvailability: { hasMore: true },
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: thread.id }),
    );
    expect(result.current.canOpenInReader).toBe(false);
    mockMembership.mockReturnValue({ matchedMessageIds: ["removed"] });
    rerender();
    expect(result.current.canOpenInReader).toBe(false);
    mockMembership.mockReturnValue({ matchedMessageIds: [] });
    rerender();
    expect(result.current.canOpenInReader).toBe(true);
    mockMembership.mockReset();
  });

  it("does not reuse an old owner's cached provider history on recovery", () => {
    const local = { thread: { id: "thread-1", messages: [] } };
    const cached = {
      thread: { id: "thread-1", messages: [{ id: "removed" }] },
    };
    mockLocalThread.mockReturnValue({
      data: local,
      localAvailability: { unscopedDeletionIds: ["removed"] },
    });
    mockUseSWR.mockReturnValue({ data: cached });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    const firstKey = JSON.stringify(mockUseSWR.mock.lastCall?.[0]);
    mockUseSWR.mockImplementationOnce((key) =>
      JSON.stringify(key) === firstKey ? { data: cached } : { isLoading: true },
    );
    mockLocalThread.mockReturnValue({
      data: local,
      deletionSession: "session-2",
    });
    rerender();
    expect(result.current.isLoading).toBe(true);
    expect(result.current.data).toBeUndefined();
  });

  it("shows provider-only mail immediately unless its own ID was deleted", () => {
    const messages = ["synced", "removed", "outside"].map((id) => ({ id }));
    const data = { thread: { id: "thread-1", messages } };
    mockUseSWR.mockReturnValue({ data });
    const local = { thread: { id: "thread-1", messages: [messages[0]] } };
    mockLocalThread.mockReturnValue({
      data: local,
      localAvailability: { unscopedDeletionIds: ["unrelated"] },
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.data).toBe(data);
    expect(result.current.incomplete).toBe(false);
    mockLocalThread.mockReturnValue({
      data: local,
      localAvailability: { unscopedDeletionIds: ["removed"] },
    });
    rerender();
    expect(result.current.data?.thread.messages).toEqual([
      messages[0],
      messages[2],
    ]);
    expect(result.current.canOpenInReader).toBe(false);
  });

  it("checks provider IDs beyond both local windows when deletions overflow", () => {
    const messages = [
      "first",
      "middle",
      "provider-only",
      "deleted",
      "last",
    ].map((id) => ({ id }));
    mockUseSWR.mockReturnValue({
      data: { thread: { id: "thread-1", messages } },
    });
    mockLocalThread.mockReturnValue({
      data: { thread: { id: "thread-1", messages: [messages[0]] } },
      localAvailability: {
        deletedMessageIds: "overflow",
        recentNonDraftMessageIds: ["last"],
      },
    });
    mockMembership.mockReturnValue({
      matchedMessageIds: ["middle"],
      deletedMessageIds: ["deleted"],
    });
    const { result } = renderHook(() => useChatThread({ id: "thread-1" }));
    expect(result.current.data?.thread.messages.map((m) => m.id)).toEqual([
      "first",
      "middle",
      "provider-only",
      "last",
    ]);
    expect(result.current.canOpenInReader).toBe(false);
    mockMembership.mockReset();
  });

  it("keeps the preview open when an older local row pushes a reply past the reader limit", () => {
    const first = { id: "first" };
    const last = { id: "last" };
    mockUseSWR.mockReturnValue({
      data: { thread: { messages: [first, last] } },
    });
    const availability = {
      hasMore: true,
      recentNonDraftMessageIds: ["last", "first"],
      readerMessageIds: ["older", "first"],
    };
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [first] } },
      localAvailability: availability,
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.data?.thread.messages).toContainEqual(last);
    expect(result.current.canOpenInReader).toBe(false);
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [first] } },
      localAvailability: {
        ...availability,
        readerMessageIds: ["first", "last"],
      },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(true);
  });

  it("keeps provider bodies and later synced pages when the deletion lookup overflows", () => {
    const a = { id: "a", textPlain: "Provider body" };
    const reply = { id: "reply" };
    mockUseSWR.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [a, { id: "old-deletion" }, reply],
        },
      },
    });
    mockLocalThread.mockReturnValue({
      data: { thread: { id: "thread-1", messages: [{ id: "a" }] } },
      localAvailability: {
        deletedMessageIds: "overflow",
        recentNonDraftMessageIds: ["reply", "a"],
        missingBodyIds: new Set(["a"]),
      },
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.data?.thread.messages).toEqual([a, reply]);
    expect(result.current.missingBodyIds?.size).toBe(0);
    expect(result.current.incomplete).toBe(true);
    expect(result.current.canOpenInReader).toBe(false);
    mockUseSWR.mockReturnValue({
      data: { thread: { id: "thread-1", messages: [a, reply] } },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(true);
  });

  it("offers explicit reconnect when the background read needs consent", () => {
    mockUseSWR.mockReturnValue({
      error: {
        message: "Expired",
        info: { errorCode: "MICROSOFT_AUTH_EXPIRED" },
      },
    });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(
      screen.getByRole("link", { name: "Reconnect" }).getAttribute("href"),
    ).toBe("/account-1/permissions/consent");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("allows synced mail to open during the provider read and retries local hydration on failure", async () => {
    const mutate = vi.fn();
    const hydrate = vi.fn();
    const refreshAll = vi.fn();
    mockLocalThread.mockReturnValue({
      data: {
        thread: {
          messages: [
            { id: "a" },
            { id: "b", textPlain: "Cached" },
            { id: "c" },
          ],
        },
      },
      localAvailability: {
        missingBodyIds: new Set(["a", "c"]),
        retryBody: hydrate,
        requestSync: vi.fn(),
      },
      mutate: refreshAll,
    });
    mockUseSWR.mockReturnValue({ isLoading: true, mutate });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.canOpenInReader).toBe(true);
    mockUseSWR.mockReturnValue({ error: new Error("Offline"), mutate });
    rerender();
    await result.current.mutate();
    expect(hydrate.mock.calls).toEqual([["a"], ["c"]]);
    expect(refreshAll).not.toHaveBeenCalled();
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("allows reader recovery after a cold provider failure with only drafts on page one", () => {
    mockUseSWR.mockReturnValue({
      error: new Error("Offline"),
      mutate: vi.fn(),
    });
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [] } },
      localAvailability: { hasMore: true, recentNonDraftMessageIds: ["a"] },
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.canOpenInReader).toBe(true);
    mockLocalThread.mockReturnValue({ data: { thread: { messages: [] } } });
    rerender();
    expect(result.current.canOpenInReader).toBe(false);
  });

  it("opens a synced thread when the first local page contains only drafts", () => {
    mockUseSWR.mockReturnValue({
      data: { thread: { messages: [{ id: "a" }] } },
    });
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [] } },
      localAvailability: { hasMore: true, recentNonDraftMessageIds: ["a"] },
    });
    const { result } = renderHook(() => useChatThread({ id: "thread-1" }));
    expect(result.current.canOpenInReader).toBe(true);
  });

  it("allows a paginated handoff only after the newest previewed reply syncs", () => {
    const firstPage = [{ id: "a" }, { id: "b" }];
    mockUseSWR.mockReturnValue({
      mutate: vi.fn(),
      data: {
        thread: {
          id: "thread-1",
          messages: [...firstPage, { id: "c" }, { id: "d" }],
        },
      },
    });
    const data = { thread: { id: "thread-1", messages: firstPage } };
    mockLocalThread.mockReturnValue({
      data,
      localAvailability: { hasMore: false, missingBodyIds: new Set() },
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.canOpenInReader).toBe(false);
    mockLocalThread.mockReturnValue({
      data,
      localAvailability: {
        hasMore: true,
        recentNonDraftMessageIds: ["c", "b", "a"],
        missingBodyIds: new Set(),
      },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(false);
    mockLocalThread.mockReturnValue({
      data,
      localAvailability: {
        hasMore: true,
        recentNonDraftMessageIds: ["d", "b", "a"],
        missingBodyIds: new Set(),
      },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(false);
    mockLocalThread.mockReturnValue({
      data,
      localAvailability: {
        hasMore: true,
        recentNonDraftMessageIds: ["d", "c", "b", "a"],
        missingBodyIds: new Set(),
      },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(true);
  });

  it("shows saved messages with an incomplete history notice if the provider fails", () => {
    mockUseSWR.mockReturnValue({ error: new Error("Unavailable") });
    mockLocalThread.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [{ id: "a", textPlain: "Saved locally" }],
        },
      },
    });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(screen.getByText("Saved locally")).toBeTruthy();
    expect(screen.getByText("This email history is incomplete.")).toBeTruthy();
  });

  it("retains a reply that arrives before the first provider response", () => {
    const mutate = vi.fn();
    const first = { thread: { messages: [{ id: "a" }] } };
    mockUseSWR.mockReturnValue({ isLoading: true, mutate });
    mockLocalThread.mockReturnValue({ data: first });
    const { rerender } = renderHook(() => useChatThread({ id: "thread-1" }));
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [{ id: "a" }, { id: "b" }] } },
    });
    rerender();
    expect(mutate).not.toHaveBeenCalled();
    mockUseSWR.mockReturnValue({ data: first, mutate });
    rerender();
    rerender();
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("preserves cached history when a partial local copy includes a new reply", () => {
    const data = { thread: { messages: [{ id: "a" }, { id: "b" }] } };
    mockUseSWR.mockReturnValue({
      data,
      error: new Error("Offline"),
      mutate: vi.fn(),
    });
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [{ id: "b" }] } },
    });
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    expect(result.current.data).toEqual(data);
    const updated = { thread: { messages: [{ id: "b" }, { id: "c" }] } };
    mockLocalThread.mockReturnValue({ data: updated });
    rerender();
    expect(result.current.data?.thread.messages).toEqual([
      { id: "a" },
      { id: "b" },
      { id: "c" },
    ]);
    expect(result.current.incomplete).toBe(true);
    expect(result.current.canOpenInReader).toBe(false);
    mockLocalThread.mockReturnValue({
      data: { thread: { messages: [{ id: "a" }, { id: "b" }, { id: "c" }] } },
    });
    rerender();
    expect(result.current.canOpenInReader).toBe(true);
    mockLocalThread.mockReturnValue({
      data: {
        thread: { id: "other-thread", messages: [{ id: "unrelated-page" }] },
      },
    });
    rerender();
    expect(result.current.data).toEqual(data);
  });

  it("keeps cached replies beyond the first local page when refreshing a new reply fails", () => {
    const messages = ["a", "b", "c", "d"].map((id) => ({ id }));
    const cached = { thread: { messages } };
    const mutate = vi.fn();
    mockUseSWR.mockReturnValue({ data: cached, mutate });
    const local = { thread: { messages: messages.slice(0, 2) } };
    const sync = (latestNonDraftMessageId: string) =>
      mockLocalThread.mockReturnValue({
        data: local,
        localAvailability: {
          hasMore: true,
          recentNonDraftMessageIds: [latestNonDraftMessageId, "c", "b", "a"],
          missingBodyIds: new Set(),
        },
      });
    sync("d");
    const { result, rerender } = renderHook(() =>
      useChatThread({ id: "thread-1" }),
    );
    sync("e");
    rerender();
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(result.current.incomplete).toBe(true);
    expect(result.current.canRetryHistory).toBe(true);
    const error = new Error("Offline");
    mockUseSWR.mockReturnValue({ data: cached, error, mutate });
    rerender();
    expect(result.current.data).toEqual(cached);
    expect(result.current.incomplete).toBe(true);
    expect(result.current.canOpenInReader).toBe(false);
    mockUseSWR.mockReturnValue({ error, mutate });
    rerender();
    expect(result.current.data).toEqual(local);
  });

  it("refreshes an open card when a reply arrives, but not for a body update", () => {
    const mutate = vi.fn().mockResolvedValue(undefined);
    const messages = [{ id: "a", textPlain: "Original" }];
    mockUseSWR.mockReturnValue({ data: { thread: { messages } }, mutate });
    mockLocalThread.mockReturnValue({
      data: { thread: { id: "thread-1", messages } },
    });
    const card = () => (
      <InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>
    );
    const { rerender } = render(card());
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    mockLocalThread.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [{ id: "a", textPlain: "Updated" }],
        },
      },
    });
    rerender(card());
    expect(mutate).not.toHaveBeenCalled();
    mockLocalThread.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [...messages, { id: "b", textPlain: "Reply" }],
        },
      },
    });
    rerender(card());
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it.each(
    [[], ["DRAFT"]].map((labelIds) => ({ labelIds })),
  )("keeps downloads active across pages and cancels them on close ($labelIds)", async ({
    labelIds,
  }) => {
    const messages = Array.from({ length: 6 }, (_, index) => ({
      id: String(index),
      labelIds,
      textPlain: "Reply",
      attachments:
        index === 5
          ? [
              {
                filename: "notes.zip",
                attachmentId: "file",
                mimeType: "application/zip",
                size: 40,
              },
            ]
          : [],
    }));
    mockUseSWR.mockReturnValue({ data: { thread: { messages } } });
    const pending = Promise.withResolvers<Blob>();
    vi.mocked(fetchAttachment)
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(new Promise(() => {}));
    const { unmount } = render(
      <InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    const download = () =>
      screen.getByRole("button", { name: "Download notes.zip" });
    fireEvent.click(download());
    fireEvent.click(screen.getByRole("button", { name: "Previous messages" }));
    expect(vi.mocked(fetchAttachment).mock.calls[0][0].signal?.aborted).toBe(
      false,
    );
    fireEvent.click(screen.getByRole("button", { name: "Next messages" }));
    expect(download().hasAttribute("disabled")).toBe(true);
    const blob = new Blob(["notes"]);
    await act(async () => pending.resolve(blob));
    expect(saveBlob).toHaveBeenCalledWith(blob, "notes.zip");
    fireEvent.click(download());
    unmount();
    expect(vi.mocked(fetchAttachment).mock.calls[1][0].signal?.aborted).toBe(
      true,
    );
  });

  it("cancels only downloads whose messages leave the conversation", async () => {
    const messages = ["first", "second"].map((id) => ({
      id,
      textPlain: id,
      attachments: [
        {
          filename: `${id}.zip`,
          attachmentId: "file",
          mimeType: "application/zip",
          size: 40,
        },
      ],
    }));
    const pending = Promise.withResolvers<Blob>();
    vi.mocked(fetchAttachment).mockReturnValue(pending.promise);
    mockUseSWR.mockReturnValue({ data: { thread: { messages } } });
    const card = () => (
      <InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>
    );
    const { rerender } = render(card());
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    for (const { id } of messages)
      fireEvent.click(
        screen.getByRole("button", { name: `Download ${id}.zip` }),
      );
    mockUseSWR.mockReturnValue({
      data: { thread: { messages: messages.slice(1) } },
    });
    rerender(card());
    const blob = new Blob(["data"]);
    await act(async () => pending.resolve(blob));
    expect(saveBlob).toHaveBeenCalledExactlyOnceWith(blob, "second.zip");
    expect(vi.mocked(fetchAttachment).mock.calls[0][0].signal?.aborted).toBe(
      true,
    );
  });

  it.each([
    "collapsed",
    "replaced",
    "recorded before sync",
    "saved reply",
    "hidden during send",
    "linked after sync",
  ])("checks a draft download when the row is %s", async (scenario) => {
    const draft = {
      id: `old-copy-${scenario}`,
      labelIds: ["DRAFT"],
      attachments: [
        {
          filename: "draft.zip",
          attachmentId: "file",
          mimeType: "application/zip",
          size: 40,
        },
      ],
    } as ThreadMessage;
    const pending = Promise.withResolvers<Blob>();
    vi.mocked(fetchAttachment).mockReturnValueOnce(pending.promise);
    if (scenario === "recorded before sync")
      rememberReplacedDraftMessage("account-1", draft.id, "new-copy");
    const reader = (hidden: boolean) => (
      <OpenedConversationAttachments
        emailAccountId="account-1"
        threadId="thread-1"
        suppressedDraftIds={
          hidden &&
          (scenario === "saved reply" || scenario === "hidden during send")
            ? new Set([draft.id])
            : undefined
        }
        messages={
          hidden &&
          (scenario === "replaced" || scenario === "linked after sync")
            ? [draft, { id: "new-copy" }]
            : [draft]
        }
      >
        {!hidden && <EmailAttachments message={draft} />}
      </OpenedConversationAttachments>
    );
    const view = render(reader(false));
    fireEvent.click(screen.getByRole("button", { name: "Download draft.zip" }));
    if (scenario === "replaced")
      rememberReplacedDraftMessage("account-1", draft.id, "new-copy");
    if (scenario !== "recorded before sync") view.rerender(reader(true));
    if (scenario === "linked after sync")
      rememberReplacedDraftMessage("account-1", draft.id, "new-copy");
    await act(async () => pending.resolve(new Blob(["data"])));
    const replaced =
      scenario !== "collapsed" && scenario !== "recorded before sync";
    expect(saveBlob).toHaveBeenCalledTimes(replaced ? 0 : 1);
    expect(vi.mocked(fetchAttachment).mock.calls[0][0].signal?.aborted).toBe(
      replaced,
    );
  });

  it("checks off-page download membership before cancelling a reader download", () => {
    let signal: AbortSignal | undefined;
    function Download() {
      const downloads = useAttachmentDownloads();
      return (
        <button
          type="button"
          onClick={() => {
            signal = downloads.start("boundary", "file");
          }}
        >
          Download
        </button>
      );
    }
    const page = (sequence: number) => (
      <OpenedConversationAttachments
        emailAccountId="account-1"
        threadId="thread-1"
        partialRevision={{ databaseEpoch: "epoch", sequence }}
        messages={[{ id: sequence === 1 ? "boundary" : "older" }]}
      >
        <Download />
      </OpenedConversationAttachments>
    );
    const view = render(page(1));
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    view.rerender(page(2));
    expect(signal?.aborted).toBe(false);
    mockMembership.mockReturnValue({ matchedMessageIds: ["boundary"] });
    view.rerender(page(3));
    expect(signal?.aborted).toBe(false);
    mockMembership.mockReturnValue({ matchedMessageIds: [] });
    view.rerender(page(4));
    expect(signal?.aborted).toBe(true);
    mockMembership.mockReset();
  });

  it.each([
    "present",
    "removed",
    "unavailable",
    "recovered",
    "timeout",
  ])("holds a finished download while off-page membership is pending (%s)", async (outcome) => {
    const message = {
      id: "boundary",
      attachments: [
        {
          filename: "file.zip",
          attachmentId: "file",
          mimeType: "application/zip",
          size: 40,
        },
      ],
    } as ThreadMessage;
    const pending = Promise.withResolvers<Blob>();
    vi.mocked(fetchAttachment).mockReturnValueOnce(pending.promise);
    const page = (sequence: number) => (
      <OpenedConversationAttachments
        emailAccountId="account-1"
        threadId="thread-1"
        partialRevision={{ databaseEpoch: "epoch", sequence }}
        messages={sequence === 1 ? [message] : [{ id: "older" }]}
      >
        {sequence === 1 && <EmailAttachments message={message} />}
      </OpenedConversationAttachments>
    );
    const view = render(page(1));
    fireEvent.click(screen.getByRole("button", { name: "Download file.zip" }));
    vi.useFakeTimers();
    try {
      view.rerender(page(2));
      await act(async () => pending.resolve(new Blob(["data"])));
      expect(saveBlob).not.toHaveBeenCalled();
      if (outcome === "unavailable" || outcome === "recovered") {
        mockMembership.mockReturnValue(null);
        view.rerender(page(3));
        expect(
          vi.mocked(fetchAttachment).mock.calls[0][0].signal?.aborted,
        ).toBe(false);
        expect(saveBlob).not.toHaveBeenCalled();
      }
      const timedOut = outcome === "timeout" || outcome === "unavailable";
      const confirmed = outcome === "present" || outcome === "recovered";
      if (timedOut) act(() => vi.advanceTimersByTime(30_000));
      else {
        mockMembership.mockReturnValue({
          matchedMessageIds: confirmed ? ["boundary"] : [],
        });
        view.rerender(page(4));
        act(() => vi.advanceTimersByTime(30_000));
      }
      expect(toastError).toHaveBeenCalledTimes(timedOut ? 1 : 0);
      expect(saveBlob).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      expect(vi.mocked(fetchAttachment).mock.calls[0][0].signal?.aborted).toBe(
        !confirmed,
      );
    } finally {
      mockMembership.mockReset();
      vi.useRealTimers();
    }
  });

  it("shares the speculative attachment budget across conversation pages", () => {
    const messages = Array.from({ length: 10 }, (_, index) => ({
      id: String(index),
      textPlain: "Reply",
      attachments: [
        {
          filename: "image.png",
          attachmentId: "file",
          mimeType: "image/png",
          size: 1024 * 1024,
        },
      ],
    }));
    mockUseSWR.mockReturnValue({ data: { thread: { messages } } });
    vi.mocked(fetchAttachment).mockReturnValue(new Promise(() => {}));
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(fetchAttachment).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "Previous messages" }));
    expect(fetchAttachment).toHaveBeenCalledTimes(3);
  });

  it("mounts only one page of bodies and keeps every older reply reachable", () => {
    const messages = Array.from({ length: 13 }, (_, index) => ({
      id: String(index),
      textHtml: `<p>Reply ${index}</p>`,
    }));
    mockUseSWR.mockReturnValue({ data: { thread: { messages } } });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    const bodies = () =>
      screen
        .getAllByTitle("Email content preview")
        .map((frame) => frame.getAttribute("srcdoc"));
    const latest = bodies();
    expect(latest.length).toBeLessThanOrEqual(5);
    expect(latest.at(-1)).toBe(messages.at(-1)?.textHtml);
    const seen = [...latest];
    for (let i = 0; i < 2; i++) {
      fireEvent.click(
        screen.getByRole("button", { name: "Previous messages" }),
      );
      expect(bodies().length).toBeLessThanOrEqual(5);
      seen.unshift(...bodies());
    }
    expect(seen).toEqual(messages.map((message) => message.textHtml));
    for (let i = 0; i < 2; i++)
      fireEvent.click(screen.getByRole("button", { name: "Next messages" }));
    expect(bodies()).toEqual(latest);
  });

  it("isolates a large body from other replies without truncating it", () => {
    const large = "x".repeat(300_000);
    mockUseSWR.mockReturnValue({
      data: {
        thread: {
          messages: [
            { id: "a", textHtml: large },
            { id: "b", textPlain: "Latest reply" },
          ],
        },
      },
    });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(screen.queryAllByTitle("Email content preview")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Previous messages" }));
    expect(
      screen.getByTitle("Email content preview").getAttribute("srcdoc")?.length,
    ).toBe(large.length);
    expect(screen.queryByText("Latest reply")).toBeNull();
  });

  it("blocks remote image loads even for a provider-only latest reply", () => {
    mockUseSWR.mockReturnValue({
      data: {
        thread: {
          messages: [
            { id: "a", textHtml: "<p>Original</p>" },
            { id: "b", textHtml: "<p>Reply</p>" },
          ],
        },
      },
    });
    render(<InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(
      screen
        .getAllByTitle("Email content preview")
        .map((frame) => frame.dataset.remoteImages),
    ).toEqual(["false", "false"]);
  });

  it("opens the entire conversation when clicking a card", () => {
    mockUseSWR.mockReturnValue({
      data: {
        thread: {
          messages: [
            { id: "a", textPlain: "Original request" },
            { id: "b", textPlain: "Follow-up reply" },
          ],
        },
      },
    });
    mockUseKnownThreadIds.mockReturnValue(
      new Map([["card-shop-123", "AAABBB+/="]]),
    );
    render(<InlineEmailCard threadid="card-shop-123">Summary</InlineEmailCard>);
    fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
    expect(mockUseSWR).toHaveBeenCalledWith(
      ["/api/threads/AAABBB%2B%2F%3D?complete=true", "account-1", "session-1"],
      expect.objectContaining({
        keepPreviousData: false,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
      }),
    );
    expect(screen.getByText("Original request")).toBeTruthy();
    expect(screen.getByText("Follow-up reply")).toBeTruthy();
  });

  it("renders the app email preview details from the menu", async () => {
    mockUseSWR.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [
            {
              id: "message-1",
              threadId: "thread-1",
              subject: "Rendered Subject",
              snippet: "Rendered snippet",
              date: "2026-03-11T11:00:00.000Z",
              historyId: "history-1",
              inline: [],
              headers: {
                from: "Sender Two <sender-two@example.com>",
                to: "user@example.com",
                date: "2026-03-11T11:00:00.000Z",
                subject: "Rendered Subject",
              },
              textPlain: "Rendered plain body",
            },
          ],
        },
      },
      isLoading: false,
      error: null,
    });

    render(<InlineEmailCard threadid="thread-1">Second</InlineEmailCard>);

    openMoreActions();
    fireEvent.click(await screen.findByText("Show details"));

    expect(screen.getByText("From:")).toBeTruthy();
    expect(
      screen.getByText("Sender Two <sender-two@example.com>"),
    ).toBeTruthy();
    expect(screen.getByText("Rendered plain body")).toBeTruthy();
  });

  it("does not link a card to a thread ID that no tool returned", () => {
    mockUseKnownThreadIds.mockReturnValue(new Map([["thread-1", "thread-1"]]));

    render(<InlineEmailCard threadid="thread-1x">Mistyped</InlineEmailCard>);

    expect(screen.getByText("Mistyped")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
    expect(mockUseSWR).not.toHaveBeenCalled();
  });

  it("links a card to a thread ID that a tool returned", () => {
    mockUseKnownThreadIds.mockReturnValue(new Map([["thread-1", "thread-1"]]));

    render(<InlineEmailCard threadid="thread-1">Known</InlineEmailCard>);

    expect(screen.getByRole("button", { name: "More actions" })).toBeTruthy();
  });

  it("opens the email over the mail screen instead of inline when it's mounted", () => {
    const store = createStore();
    store.set(mailScreenMountedAtom, true);
    mockUseSWR.mockClear();

    render(
      <JotaiProvider store={store}>
        <InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>
      </JotaiProvider>,
    );
    const card = screen.getByRole("button", { name: /Summary/ });

    fireEvent.click(card);
    expect(store.get(mailPreviewAtom)).toEqual({
      emailAccountId: "account-1",
      threadId: "thread-1",
    });
    expect(card.getAttribute("aria-current")).toBe("true");
    expect(mockUseSWR).not.toHaveBeenCalled();

    fireEvent.click(card);
    expect(store.get(mailPreviewAtom)).toBeNull();
  });

  it("doesn't open the email when an action is chosen from its menu", async () => {
    const store = createStore();
    store.set(mailScreenMountedAtom, true);

    render(
      <JotaiProvider store={store}>
        <InlineEmailCard threadid="thread-1">Summary</InlineEmailCard>
      </JotaiProvider>,
    );
    openMoreActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }));

    await waitFor(() => expect(mockArchiveThreadAction).toHaveBeenCalled());
    expect(store.get(mailPreviewAtom)).toBeNull();
  });

  it("numbers a card only inside an email list", () => {
    const { unmount } = render(
      <InlineEmailCard threadid="thread-1" index={3}>
        Standalone
      </InlineEmailCard>,
    );
    expect(screen.queryByText("3.")).toBeNull();
    unmount();

    render(
      <InlineEmailList>
        <InlineEmailCard threadid="thread-1" index={3}>
          Listed
        </InlineEmailCard>
      </InlineEmailList>,
    );
    expect(screen.getByText("3.")).toBeTruthy();
  });

  it("shows the archive action even when action is none", async () => {
    render(<InlineEmailCard threadid="thread-1">Second</InlineEmailCard>);

    openMoreActions();

    expect(screen.getByRole("menuitem", { name: "Archive" })).toBeTruthy();
  });

  it("renders the preview when message headers are missing", () => {
    mockUseSWR.mockReturnValue({
      data: {
        thread: {
          id: "thread-1",
          messages: [
            {
              id: "message-1",
              threadId: "thread-1",
              subject: "Fallback Subject",
              snippet: "Fallback snippet",
              date: "2026-03-11T11:00:00.000Z",
              historyId: "history-1",
              inline: [],
              textPlain: "Fallback body",
            },
          ],
        },
      },
      isLoading: false,
      error: null,
    });

    render(<InlineEmailCard threadid="thread-1">Second</InlineEmailCard>);

    fireEvent.click(screen.getByRole("button", { name: /Second/ }));

    expect(screen.getByText("Fallback body")).toBeTruthy();
  });
});

describe("InlineEmailList", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLocalThread.mockReturnValue({});
    mockUseKnownThreadIds.mockReturnValue(null);

    mockUseAccount.mockReturnValue({
      emailAccountId: "account-1",
      provider: "google",
      userEmail: "user@example.com",
    });

    mockUseEmailLookup.mockReturnValue(new Map());
    mockArchiveThreadAction.mockResolvedValue({});
    mockMarkReadThreadAction.mockResolvedValue({});
    mockQueueAction.mockReset();
    mockUseSWR.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
    });
  });

  it("archives all cards using the dedicated threadid attribute", async () => {
    render(
      createElement(
        InlineEmailList,
        null,
        createElement(InlineEmailCard, { threadid: "thread-1" }, "First"),
        createElement(InlineEmailCard, { threadid: "thread-2" }, "Second"),
      ),
    );

    fireEvent.click(screen.getAllByRole("button")[0]);

    await waitFor(() => {
      expect(mockArchiveThreadAction).toHaveBeenCalledTimes(2);
    });

    expect(mockArchiveThreadAction).toHaveBeenNthCalledWith(1, "account-1", {
      threadId: "thread-1",
    });
    expect(mockArchiveThreadAction).toHaveBeenNthCalledWith(2, "account-1", {
      threadId: "thread-2",
    });
    expect(mockQueueAction).toHaveBeenCalledWith("archive_threads", [
      "thread-1",
      "thread-2",
    ]);
  });

  it("leaves cards with unknown thread IDs out of archive all", async () => {
    mockUseKnownThreadIds.mockReturnValue(new Map([["thread-1", "thread-1"]]));

    render(
      createElement(
        InlineEmailList,
        null,
        createElement(InlineEmailCard, { threadid: "thread-1" }, "First"),
        createElement(InlineEmailCard, { threadid: "thread-2x" }, "Second"),
      ),
    );

    fireEvent.click(screen.getAllByRole("button")[0]);

    await waitFor(() => {
      expect(mockArchiveThreadAction).toHaveBeenCalledTimes(1);
    });
    expect(mockArchiveThreadAction).toHaveBeenCalledWith("account-1", {
      threadId: "thread-1",
    });
  });

  it("disables archive all after archive all succeeds", async () => {
    vi.useFakeTimers();

    try {
      render(
        <InlineEmailList>
          <InlineEmailCard threadid="thread-1">First</InlineEmailCard>
          <InlineEmailCard threadid="thread-2">Second</InlineEmailCard>
        </InlineEmailList>,
      );

      const archiveAllButton = screen.getAllByRole("button")[0];

      fireEvent.click(archiveAllButton);

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect((archiveAllButton as HTMLButtonElement).disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("collapses fully archived sections into a compact summary", async () => {
    vi.useFakeTimers();

    try {
      render(
        <InlineEmailList>
          <InlineEmailCard threadid="thread-1">First</InlineEmailCard>
          <InlineEmailCard threadid="thread-2">Second</InlineEmailCard>
        </InlineEmailList>,
      );

      fireEvent.click(screen.getAllByRole("button")[0]);

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockQueueAction).toHaveBeenCalledWith("archive_threads", [
        "thread-1",
        "thread-2",
      ]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });

      expect(screen.getByText("Completed emails")).toBeTruthy();
      expect(screen.getByText("2 archived")).toBeTruthy();
      expect(screen.queryByText("First")).toBeNull();
      expect(screen.queryByText("Second")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("collapses fully marked-read sections into a compact summary", async () => {
    vi.useFakeTimers();

    try {
      render(
        <InlineEmailList>
          <InlineEmailCard threadid="thread-1">First</InlineEmailCard>
          <InlineEmailCard threadid="thread-2">Second</InlineEmailCard>
        </InlineEmailList>,
      );

      fireEvent.click(screen.getAllByRole("button")[1]);

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockQueueAction).toHaveBeenCalledWith("mark_read_threads", [
        "thread-1",
        "thread-2",
      ]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });

      expect(screen.getByText("Completed emails")).toBeTruthy();
      expect(screen.getByText("2 marked read")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

function openMoreActions() {
  fireEvent.pointerDown(screen.getByRole("button", { name: "More actions" }), {
    button: 0,
    ctrlKey: false,
  });
}
