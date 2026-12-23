// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationView } from "@inboxzero/mail-core/ports/mail-store";
import type { QuerySnapshot } from "@inboxzero/mail-core/queries";
import { useConversationMembership, useThread } from "./useThread";

const desktopIpc = vi.hoisted(() => vi.fn(() => false));
vi.mock("@/utils/mail-engine/desktop-ipc", () => ({
  hasDesktopMailEngineIpc: desktopIpc,
}));

const mail = vi.hoisted(() => ({
  client: {
    observeConversation: vi.fn(),
    ensureMessageContent: vi.fn(),
    requestSync: vi.fn(),
  },
}));

vi.mock("@inboxzero/mail-react/MailEngineProvider", () => ({
  useOptionalMailClient: () => mail.client,
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "account" }),
}));

const mockDemand = vi.hoisted(() => vi.fn());
vi.mock("@/utils/mail-engine/MailEngineHost", () => ({
  useMailEngineDemand: mockDemand,
}));

describe("useThread", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    desktopIpc.mockReturnValue(false);
    mail.client.ensureMessageContent.mockResolvedValue({ status: "scheduled" });
    mail.client.requestSync.mockResolvedValue({ status: "scheduled" });
  });

  it("distinguishes an unavailable engine from a pending deletion check", () => {
    mail.client.observeConversation.mockReturnValue(
      handle({
        status: "loading",
        revision: null,
        data: null,
        refreshing: false,
        error: null,
      }),
    );
    const { result, rerender } = renderHook(() => useThread({ id: "c-1" }));
    expect(result.current.allowProviderFallback).toBe(false);
    mockDemand.mockReturnValueOnce("unavailable");
    rerender();
    expect(result.current.allowProviderFallback).toBe(true);
  });

  it("withholds provider history when an existing mailbox becomes unavailable", () => {
    mail.client.observeConversation.mockReturnValue(
      handle({
        status: "unavailable",
        data: null,
        error: null,
        refreshing: false,
        revision: null,
      }),
    );
    const { result } = renderHook(() =>
      useThread({ id: "c-1" }, { includeUnscopedDeletions: true }),
    );
    expect(result.current.allowProviderFallback).toBe(false);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeTruthy();
  });

  it("retries a failed mailbox startup before reading unverified history", async () => {
    const retry = vi.fn();
    mockDemand.mockReturnValue({ retry });
    mail.client.observeConversation.mockReturnValue(
      handle({
        status: "loading",
        data: null,
        error: null,
        refreshing: false,
        revision: null,
      }),
    );
    const { result } = renderHook(() =>
      useThread({ id: "c-1" }, { includeUnscopedDeletions: true }),
    );
    mockDemand.mockReset();
    expect(result.current.error).toBeTruthy();
    await result.current.mutate();
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each([
    true,
    false,
  ])("limits legacy IPC reads without capping the browser (desktop %s)", (desktop) => {
    desktopIpc.mockReturnValue(desktop);
    mail.client.observeConversation.mockReturnValue(
      handle(readySnapshot(view({ nextPage: "more" }))),
    );
    const { result } = renderHook(() => useThread({ id: "c-1" }));
    act(() => result.current.localAvailability?.loadMore());
    act(() => result.current.localAvailability?.loadMore());
    expect(
      mail.client.observeConversation.mock.calls.map(
        ([, page]) => page.pageSize,
      ),
    ).toEqual(desktop ? [50, 100] : [50, 100, 150]);
    expect(result.current.localAvailability?.canLoadMore).toBe(!desktop);
  });

  it("stops pagination at the reader ceiling and flags a displaced preview reply", () => {
    mail.client.observeConversation.mockReturnValue(
      handle(
        readySnapshot(
          view({
            nextPage: "m-1",
            deletionSession: "current",
            readerPageLimit: 50,
            readerMessageIds: ["m-1"],
          }),
        ),
      ),
    );
    const { result } = renderHook(() =>
      useThread(
        { id: "c-1" },
        {
          preview: {
            emailAccountId: "account",
            threadId: "c-1",
            messages: [{ id: "later", textPlain: "Reply", inline: [] }],
          },
        },
      ),
    );
    expect(result.current.localAvailability?.hasMore).toBe(true);
    expect(result.current.localAvailability?.canLoadMore).toBe(false);
    expect(result.current.localAvailability?.previewOutOfReach).toBe(true);
    act(() => result.current.localAvailability?.loadMore());
    expect(mail.client.observeConversation).toHaveBeenCalledTimes(1);
  });

  it("only uses targeted deletion checks current with the mailbox", () => {
    const ids = new Set(["middle", "removed"]);
    const checked = view({
      matchedMessageIds: ["middle"],
      deletedMessageIds: ["removed"],
    });
    mail.client.observeConversation.mockReturnValue(
      handle(readySnapshot(checked)),
    );
    const { result, rerender } = renderHook(
      (sequence: number) =>
        useConversationMembership("account", "c-1", ids, {
          databaseEpoch: "epoch",
          sequence,
        }),
      { initialProps: 1 },
    );
    expect(mail.client.observeConversation).toHaveBeenCalledWith(
      { accountId: "account", conversationId: "c-1" },
      expect.objectContaining({ checkMessageIds: ["middle", "removed"] }),
    );
    expect(result.current.data?.matchedMessageIds).toEqual(["middle"]);
    rerender(2);
    expect(result.current.status).toBe("pending");
  });

  it("rejects retained membership data after a failed refresh", () => {
    const ids = new Set(["removed"]);
    const prior = readySnapshot(view({ matchedMessageIds: ["removed"] }));
    mail.client.observeConversation.mockReturnValue(
      handle({
        ...prior,
        status: "error",
        error: { code: "unavailable", retryable: true },
      }),
    );
    const { result } = renderHook(() =>
      useConversationMembership("account", "c-1", ids, prior.revision),
    );
    expect(result.current).toEqual({ status: "unavailable", data: undefined });
  });

  it("keeps the ready legacy preview and provider fallback when the extended read fails", () => {
    mail.client.observeConversation.mockImplementation((_key, page) =>
      page.pageSize === 100
        ? handle({
            status: "error",
            revision: null,
            data: null,
            refreshing: false,
            error: { code: "unavailable", retryable: true },
          })
        : handle(readySnapshot(view({ nextPage: "more" }))),
    );
    const { result } = renderHook(() =>
      useThread({ id: "c-1" }, { includeUnscopedDeletions: true }),
    );
    expect(result.current.data?.thread.messages[0]?.textPlain).toBe("Hi there");
    expect(result.current.allowProviderFallback).toBe(true);
    expect(result.current.error).toBeUndefined();
  });

  it("checks up to the legacy reader limit when the engine lacks session metadata", () => {
    const first = message({ content: { status: "not_requested" } });
    const second = message({
      key: { accountId: "account", messageId: "m-2" },
      content: { status: "not_requested" },
    });
    mail.client.observeConversation.mockImplementation((_key, page) =>
      handle(
        readySnapshot(
          view(
            page.pageSize === 100
              ? { messages: [first, second] }
              : { nextPage: "more", messages: [first] },
          ),
        ),
      ),
    );
    const { result } = renderHook(() =>
      useThread({ id: "c-1" }, { includeUnscopedDeletions: true }),
    );
    expect(result.current.localAvailability?.recentNonDraftMessageIds).toEqual([
      "m-1",
      "m-2",
    ]);
    expect(mail.client.observeConversation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ pageSize: 100 }),
    );
    expect(mail.client.ensureMessageContent).toHaveBeenCalledOnce();
  });

  it("projects an engine conversation onto the reader thread", async () => {
    const snapshot = readySnapshot(view());
    mail.client.observeConversation.mockReturnValue(handle(snapshot));
    const { result } = renderHook(() =>
      useThread(
        { id: "c-1" },
        {
          includeDrafts: true,
          localMail: true,
          preview: {
            emailAccountId: "account",
            threadId: "c-1",
            messages: [{ id: "m-1", textPlain: "Old preview", inline: [] }],
          },
        },
      ),
    );
    await waitFor(() => expect(result.current.data?.thread.id).toBe("c-1"));
    expect(result.current.data?.thread.messages[0]?.textPlain).toBe("Hi there");
    expect(result.current.localAvailability?.allowRemoteImages).toBe(false);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.localAvailability?.missingBodyIds.size).toBe(0);
  });

  it.each([
    "unavailable",
    "not_requested",
  ] as const)("keeps preview bodies readable and retryable for %s local content", async (status) => {
    mail.client.observeConversation.mockReturnValue(
      handle(
        readySnapshot(
          view({
            messages: [message({ content: { status } })],
          }),
        ),
      ),
    );
    const preview = {
      emailAccountId: "account",
      threadId: "c-1",
      messages: [
        { id: "m-1", textHtml: "<p>Readable</p>", inline: [] },
        { id: "gone", textPlain: "Deleted", inline: [] },
      ],
    };
    const { result, rerender } = renderHook(
      (fallback: typeof preview) =>
        useThread({ id: "c-1" }, { preview: fallback }),
      { initialProps: preview },
    );
    expect(result.current.data?.thread.messages).toMatchObject([
      { id: "m-1", textHtml: "<p>Readable</p>" },
    ]);
    expect(result.current.localAvailability?.missingBodyIds.size).toBe(0);
    expect(result.current.localAvailability?.allowRemoteImages).toBe(false);
    expect(mail.client.ensureMessageContent).toHaveBeenCalled();
    mail.client.ensureMessageContent.mockClear();
    await result.current.localAvailability?.failedBodyRetries.get("m-1")?.();
    expect(mail.client.ensureMessageContent).toHaveBeenCalledExactlyOnceWith({
      accountId: "account",
      messageId: "m-1",
    });
    for (const other of [
      { ...preview, emailAccountId: "other" },
      { ...preview, threadId: "other" },
    ]) {
      rerender(other);
      expect(result.current.localAvailability?.allowRemoteImages).toBe(true);
      expect(result.current.localAvailability?.missingBodyIds.has("m-1")).toBe(
        true,
      );
      expect(result.current.data?.thread.messages[0]?.textHtml).toBeUndefined();
    }
  });

  it("keeps file and inline attachment controls on matching preview messages", () => {
    const pdf = {
      attachmentId: "pdf",
      filename: "invoice.pdf",
      mimeType: "application/pdf",
      size: 100,
      headers: {
        "content-description": "",
        "content-id": "",
        "content-transfer-encoding": "base64",
        "content-type": "application/pdf",
      },
    };
    const logo = {
      ...pdf,
      attachmentId: "logo",
      filename: "logo.png",
      mimeType: "image/png",
      headers: {
        ...pdf.headers,
        "content-id": "logo",
        "content-type": "image/png",
      },
    };
    mail.client.observeConversation.mockReturnValue(
      handle(
        readySnapshot(
          view({
            messages: [
              message({ content: { status: "not_requested" } }),
              message({
                key: { accountId: "account", messageId: "m-2" },
                content: { status: "unavailable" },
              }),
            ],
          }),
        ),
      ),
    );
    const preview = {
      emailAccountId: "account",
      threadId: "c-1",
      messages: [
        {
          id: "m-1",
          textHtml: '<img src="cid:logo">',
          attachments: [pdf],
          inline: [logo],
        },
        { id: "m-2", attachments: [pdf], inline: [] },
      ],
    };
    const { result } = renderHook(() => useThread({ id: "c-1" }, { preview }));
    expect(result.current.data?.thread.messages).toMatchObject(
      preview.messages,
    );
    expect(result.current.localAvailability?.missingBodyIds.size).toBe(0);
  });

  it("requests missing bodies and reports them as unavailable", async () => {
    const conversation = view({
      messages: [
        message({
          content: { status: "not_requested" },
        }),
      ],
    });
    mail.client.observeConversation.mockReturnValue(
      handle(readySnapshot(conversation)),
    );
    const { result } = renderHook(() => useThread({ id: "c-1" }));
    await waitFor(() =>
      expect(result.current.localAvailability?.missingBodyIds.has("m-1")).toBe(
        true,
      ),
    );
    expect(mail.client.ensureMessageContent).toHaveBeenCalledWith({
      accountId: "account",
      messageId: "m-1",
    });
  });

  it("retries unavailable content for the selected message while mounted", async () => {
    mail.client.observeConversation.mockReturnValue(
      handle(
        readySnapshot(
          view({
            messages: [message({ content: { status: "unavailable" } })],
          }),
        ),
      ),
    );
    const { result } = renderHook(() => useThread({ id: "c-1" }));
    expect(mail.client.ensureMessageContent).toHaveBeenCalledTimes(1);
    await result.current.localAvailability?.retryBody("m-1");
    expect(mail.client.ensureMessageContent).toHaveBeenCalledTimes(2);
    expect(mail.client.ensureMessageContent).toHaveBeenLastCalledWith({
      accountId: "account",
      messageId: "m-1",
    });
  });

  it("never publishes the previous conversation after switching readers", async () => {
    mail.client.observeConversation.mockImplementation((key) =>
      handle(readySnapshot(view({ key }))),
    );
    const rendered: Array<{ requested: string; received?: string }> = [];
    const { rerender, result } = renderHook(
      ({ id }) => {
        const thread = useThread({ id });
        rendered.push({ requested: id, received: thread.data?.thread.id });
        return thread;
      },
      { initialProps: { id: "c-1" } },
    );
    await waitFor(() => expect(result.current.data?.thread.id).toBe("c-1"));
    rerender({ id: "c-2" });
    await waitFor(() => expect(result.current.data?.thread.id).toBe("c-2"));
    expect(
      rendered.filter(
        ({ requested, received }) => received && requested !== received,
      ),
    ).toEqual([]);
  });

  it("keeps the reader thread when a republished view has the same messages", async () => {
    let snapshot = readySnapshot(view());
    const listeners = new Set<() => void>();
    mail.client.observeConversation.mockReturnValue({
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      close: () => undefined,
    });
    const publish = (next: ConversationView) => {
      snapshot = readySnapshot(next);
      for (const listener of listeners) listener();
    };
    const { result } = renderHook(() => useThread({ id: "c-1" }));
    await waitFor(() => expect(result.current.data?.thread.id).toBe("c-1"));
    const loaded = result.current.data;

    act(() => publish(view({ coverage: [] })));
    expect(result.current.data).toBe(loaded);

    act(() =>
      publish(view({ messages: [message({ pendingOperationIds: ["op"] })] })),
    );
    expect(result.current.data).not.toBe(loaded);

    // A reply on a later page changes neither the visible messages nor the cursor.
    const page = view({
      nextPage: "m-1",
      recentNonDraftMessageIds: ["m-2", "m-1"],
    });
    act(() => publish(page));
    // Backfilled rows can move a reply across the reader limit without changing this page.
    for (const readerMessageIds of [
      ["m-1", "older"],
      ["m-1", "m-2"],
      undefined,
    ]) {
      act(() => publish({ ...page, readerMessageIds }));
      expect(result.current.localAvailability?.readerMessageIds).toEqual(
        readerMessageIds,
      );
    }
    act(() => publish({ ...page, deletedMessageIds: ["m-old"] }));
    expect(result.current.localAvailability?.deletedMessageIds).toEqual([
      "m-old",
    ]);
    act(() =>
      publish({ ...page, recentNonDraftMessageIds: ["m-3", "m-2", "m-1"] }),
    );
    expect(
      result.current.localAvailability?.recentNonDraftMessageIds?.[0],
    ).toBe("m-3");
  });

  it("shows a queued send that arrives with the same synced messages", async () => {
    let snapshot = readySnapshot(view());
    const listeners = new Set<() => void>();
    mail.client.observeConversation.mockReturnValue({
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      close: () => undefined,
    });
    const { result } = renderHook(() => useThread({ id: "c-1" }));
    await waitFor(() => expect(result.current.data?.thread.id).toBe("c-1"));

    act(() => {
      snapshot = readySnapshot(
        view({
          outgoing: [
            {
              operationId: "send-1",
              status: "queued",
              metadata: { ...message().metadata, roles: ["sent"] },
              html: "<p>On my way</p>",
            },
          ],
        }),
      );
      for (const listener of listeners) listener();
    });

    expect(
      result.current.localAvailability?.outgoing.map(({ message }) => [
        message.id,
        message.textHtml,
      ]),
    ).toEqual([["outgoing:send-1", "<p>On my way</p>"]]);
  });

  it("does not load a reader without a thread id", () => {
    const { result } = renderHook(() => useThread({ id: null }));
    expect(result.current.data).toBeUndefined();
    expect(result.current.isLoading).toBe(false);
    expect(mail.client.observeConversation).not.toHaveBeenCalled();
  });

  it("surfaces a reader error the thread view can display", async () => {
    mail.client.observeConversation.mockReturnValue(
      handle({
        status: "error",
        revision: null,
        data: null,
        refreshing: false,
        error: { code: "not_found", retryable: false },
      }),
    );
    const { result } = renderHook(() => useThread({ id: "c-missing" }));
    await waitFor(() =>
      expect(result.current.error).toEqual({
        error: "This conversation isn't available yet.",
        info: { error: "This conversation isn't available yet." },
      }),
    );
    expect(result.current.isLoading).toBe(false);
  });

  it("demands the mail engine only when a thread id is provided", () => {
    renderHook(() => useThread({ id: null }));
    expect(mockDemand).toHaveBeenCalledWith(false);

    renderHook(() => useThread({ id: "c-1" }));
    expect(mockDemand).toHaveBeenCalledWith(true);
  });
});

function handle(snapshot: QuerySnapshot<ConversationView>) {
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listener();
      return () => undefined;
    },
    close: () => undefined,
  };
}

function readySnapshot(
  data: ConversationView,
): QuerySnapshot<ConversationView> {
  return {
    status: "ready",
    revision: { databaseEpoch: "epoch", sequence: 1 },
    data,
    refreshing: false,
    error: null,
  };
}

function view(overrides: Partial<ConversationView> = {}): ConversationView {
  return {
    key: { accountId: "account", conversationId: "c-1" },
    messages: [message()],
    nextPage: null,
    coverage: [
      {
        accountId: "account",
        scopeId: "account",
        metadata: "complete",
        content: "partial",
        indexedContent: "partial",
        lastCompletedSyncAtMs: 1,
      },
    ],
    ...overrides,
  };
}

function message(
  overrides: Partial<ConversationView["messages"][number]> = {},
): ConversationView["messages"][number] {
  return {
    key: { accountId: "account", messageId: "m-1" },
    metadata: {
      subject: "Hello",
      preview: "Hi there",
      from: "Ada <ada@example.com>",
      to: ["user@example.com"],
      cc: [],
      receivedAtMs: 1_700_000_000_000,
      read: false,
      starred: false,
      folderId: null,
      labelIds: [],
      categoryIds: [],
      roles: ["inbox"],
      hasAttachments: false,
    },
    content: {
      status: "available",
      html: null,
      text: "Hi there",
      attachments: [],
      isMeetingInvitation: false,
    },
    pendingOperationIds: [],
    ...overrides,
  };
}
