// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationView } from "@inboxzero/mail-core/ports/mail-store";
import type { QuerySnapshot } from "@inboxzero/mail-core/queries";
import { isMissingConversation, useThread } from "./useThread";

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
    mail.client.ensureMessageContent.mockResolvedValue({ status: "scheduled" });
    mail.client.requestSync.mockResolvedValue({ status: "scheduled" });
  });

  it("projects an engine conversation onto the reader thread", async () => {
    const snapshot = readySnapshot(view());
    mail.client.observeConversation.mockReturnValue(handle(snapshot));
    const { result } = renderHook(() =>
      useThread({ id: "c-1" }, { includeDrafts: true, localMail: true }),
    );
    await waitFor(() => expect(result.current.data?.thread.id).toBe("c-1"));
    expect(result.current.data?.thread.messages[0]?.textPlain).toBe("Hi there");
    expect(result.current.isLoading).toBe(false);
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

describe("useThread for conversations the local store dropped", () => {
  const remoteThread = {
    thread: {
      id: "c-1",
      snippet: "From the mailbox",
      messages: [{ id: "m-remote", threadId: "c-1" }],
    },
  };

  function wrapper(fetcher: (key: unknown) => Promise<unknown>) {
    return ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ fetcher, provider: () => new Map() }}>
        {children}
      </SWRConfig>
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads the conversation from the mailbox when asked to", async () => {
    mail.client.observeConversation.mockReturnValue(
      handle(readySnapshot(view({ messages: [] }))),
    );
    const fetcher = vi.fn().mockResolvedValue(remoteThread);

    const { result } = renderHook(
      () =>
        useThread(
          { id: "c-1" },
          { includeDrafts: true, localMail: true, fetchWhenMissing: true },
        ),
      { wrapper: wrapper(fetcher) },
    );

    await waitFor(() =>
      expect(result.current.data?.thread.snippet).toBe("From the mailbox"),
    );
    expect(fetcher).toHaveBeenCalledWith([
      "/api/threads/c-1?includeDrafts=true",
      "account",
    ]);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.localAvailability).toBeUndefined();
  });

  it("keeps reading locally when the store holds the conversation", async () => {
    mail.client.observeConversation.mockReturnValue(
      handle(readySnapshot(view())),
    );
    const fetcher = vi.fn().mockResolvedValue(remoteThread);

    const { result } = renderHook(
      () => useThread({ id: "c-1" }, { fetchWhenMissing: true }),
      { wrapper: wrapper(fetcher) },
    );

    await waitFor(() => expect(result.current.data?.thread.id).toBe("c-1"));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("never fetches unless asked", async () => {
    mail.client.observeConversation.mockReturnValue(
      handle(readySnapshot(view({ messages: [] }))),
    );
    const fetcher = vi.fn().mockResolvedValue(remoteThread);

    renderHook(() => useThread({ id: "c-1" }), {
      wrapper: wrapper(fetcher),
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports a failed mailbox read as an error", async () => {
    mail.client.observeConversation.mockReturnValue(
      handle(readySnapshot(view({ messages: [] }))),
    );
    const fetcher = vi.fn().mockRejectedValue(new Error("offline"));

    const { result } = renderHook(
      () => useThread({ id: "c-1" }, { fetchWhenMissing: true }),
      { wrapper: wrapper(fetcher) },
    );

    await waitFor(() => expect(result.current.error).toBeDefined());
    expect(result.current.isLoading).toBe(false);
  });
});

describe("isMissingConversation", () => {
  it("is missing when the store answers with no messages", () => {
    expect(isMissingConversation(readySnapshot(view({ messages: [] })))).toBe(
      true,
    );
  });

  it("is not missing while loading, or with messages or pending sends", () => {
    expect(
      isMissingConversation({ status: "loading", data: null, error: null }),
    ).toBe(false);
    expect(isMissingConversation(readySnapshot(view()))).toBe(false);
    expect(
      isMissingConversation(
        readySnapshot(
          view({
            messages: [],
            outgoing: [{}] as ConversationView["outgoing"],
          }),
        ),
      ),
    ).toBe(false);
  });

  it("is missing when the store reports the conversation not found", () => {
    expect(
      isMissingConversation({
        status: "error",
        data: null,
        error: { code: "not_found", retryable: false },
      }),
    ).toBe(true);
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
