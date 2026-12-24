import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OperationState } from "@inboxzero/mail-core/operations";
import type { QueryHandle } from "@inboxzero/mail-core/queries";
import { queueReaderEmail, waitForReaderEmailSettlement } from "./queued-reply";
import { UNDO_SEND_DELAY_MS } from "./undo-send";
import { shouldClearAfterDelivery } from "@/utils/mail-engine/compose-policy";
import { admissionRejectionCopy } from "@/utils/mail-engine/admission-notice";

describe("queueReaderEmail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns immediately after durably queueing while offline", async () => {
    const client = createClient();
    const outcome = await queueReaderEmail({
      client,
      email: createEmail(),
      emailAccountId: "account-two",
      messageIds: ["message"],
      online: false,
      threadId: "thread",
    });

    expect(client.saveDraft).toHaveBeenCalledOnce();
    expect(client.submitSend).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "thread",
        replyTo: { accountId: "account-two", messageId: "message" },
        notBeforeMs: expect.any(Number),
      }),
    );
    const notBeforeMs = client.submitSend.mock.calls[0]?.[0]?.notBeforeMs;
    expect(notBeforeMs).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
    expect(outcome).toEqual({
      reason: "offline",
      status: "queued",
      threadId: "thread",
    });
    expect(client.observeOperation).not.toHaveBeenCalled();
  });

  it("admits a new message without a reply target", async () => {
    const client = createClient();
    await queueReaderEmail({
      client,
      email: createEmail(),
      emailAccountId: "account-two",
      messageIds: [],
      online: false,
      threadId: "compose:new-message",
    });
    expect(client.submitSend).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "compose:new-message",
        replyTo: null,
      }),
    );
  });

  it("freezes the provider draft id into the sendable engine draft", async () => {
    const client = createClient();
    await queueReaderEmail({
      client,
      email: { ...createEmail(), providerDraftId: "gmail-draft-1" },
      emailAccountId: "account-two",
      messageIds: [],
      online: false,
      threadId: "compose:new-message",
    });
    expect(client.saveDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          providerDraftId: "gmail-draft-1",
        }),
      }),
    );
  });

  it("reuses a draft identity and refuses a conflicting send payload", async () => {
    const client = createClient({
      handle: createHandle({ status: "queued" }),
    });
    client.submitSend.mockResolvedValue({
      status: "rejected",
      code: "invalid",
    });
    await expect(
      queueReaderEmail({
        client,
        email: { ...createEmail(), messageHtml: "Changed" },
        emailAccountId: "account",
        messageIds: ["message"],
        mutationId: "mutation",
        online: false,
        threadId: "thread",
      }),
    ).rejects.toThrow("different content");
  });

  it.each([
    "cancelled",
    "superseded",
  ] as const)("resends under a new command after the previous send was %s", async (status) => {
    const client = createClient({
      handle: createHandle({ status }),
    });
    client.submitSend
      .mockResolvedValueOnce({ status: "rejected", code: "invalid" })
      .mockResolvedValueOnce({ status: "queued" });

    const outcome = await queueReaderEmail({
      client,
      email: createEmail(),
      emailAccountId: "account",
      holdForUndo: true,
      messageIds: ["message"],
      mutationId: "mutation",
      online: true,
      threadId: "thread",
    });

    expect(client.submitSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        commandId: "mutation-retry-1",
        draft: { accountId: "account", draftId: "mutation-retry-1" },
      }),
    );
    expect(outcome).toMatchObject({
      status: "held",
      mutationId: "mutation-retry-1",
    });
  });

  it("resends after undoing both the original send and its retry", async () => {
    const handles: Record<string, ReturnType<typeof createHandle>> = {
      mutation: createHandle({ status: "cancelled" }),
      "mutation-retry-1": createHandle({ status: "cancelled" }),
    };
    const client = createClient();
    client.observeOperation.mockImplementation(
      ({ operationId }: { operationId: string }) => handles[operationId],
    );
    client.submitSend
      .mockResolvedValueOnce({ status: "rejected", code: "invalid" })
      .mockResolvedValueOnce({ status: "rejected", code: "invalid" })
      .mockResolvedValueOnce({ status: "queued" });

    const outcome = await queueReaderEmail({
      client,
      email: { ...createEmail(), messageHtml: "<p>Edited reply</p>" },
      emailAccountId: "account",
      holdForUndo: true,
      messageIds: ["message"],
      mutationId: "mutation",
      online: true,
      threadId: "thread",
    });

    expect(outcome).toMatchObject({
      status: "held",
      mutationId: "mutation-retry-2",
    });
    expect(client.submitSend).toHaveBeenCalledTimes(3);
    expect(client.submitSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        commandId: "mutation-retry-2",
        draft: { accountId: "account", draftId: "mutation-retry-2" },
      }),
    );
    for (const handle of Object.values(handles)) {
      expect(handle.close).toHaveBeenCalledOnce();
    }
  });

  it("keeps blocking a duplicate while a resent send is still pending", async () => {
    const handles: Record<string, ReturnType<typeof createHandle>> = {
      mutation: createHandle({ status: "cancelled" }),
      "mutation-retry-1": createHandle({ status: "queued" }),
    };
    const client = createClient();
    client.observeOperation.mockImplementation(
      ({ operationId }: { operationId: string }) => handles[operationId],
    );
    client.submitSend.mockResolvedValue({
      status: "rejected",
      code: "invalid",
    });
    await expect(
      queueReaderEmail({
        client,
        email: createEmail(),
        emailAccountId: "account",
        messageIds: ["message"],
        mutationId: "mutation",
        online: true,
        threadId: "thread",
      }),
    ).rejects.toThrow("different content");
    expect(client.submitSend).toHaveBeenCalledTimes(2);
  });

  it("keeps refusing a conflicting send while the first one is still pending", async () => {
    const client = createClient({
      handle: createHandle({ status: "queued" }),
    });
    client.submitSend.mockResolvedValue({
      status: "rejected",
      code: "invalid",
    });
    const revertSubmitting = vi.fn();
    await expect(
      queueReaderEmail({
        client,
        email: createEmail(),
        emailAccountId: "account",
        messageIds: ["message"],
        mutationId: "mutation",
        online: true,
        onSubmitting: () => revertSubmitting,
        threadId: "thread",
      }),
    ).rejects.toThrow("different content");
    expect(client.submitSend).toHaveBeenCalledOnce();
    // The pending send's message must not stay hidden as if this one replaced it.
    expect(revertSubmitting).toHaveBeenCalledOnce();
  });

  it("explains a full command queue instead of a generic send failure", async () => {
    const client = createClient();
    client.submitSend.mockResolvedValue({
      status: "rejected",
      code: "queue_full",
    });
    await expect(
      queueReaderEmail({
        client,
        email: createEmail(),
        emailAccountId: "account",
        messageIds: ["message"],
        online: false,
        threadId: "thread",
      }),
    ).rejects.toThrow(admissionRejectionCopy("queue_full"));
  });

  it("observes the persisted provider result while online", async () => {
    const handle = createHandle({ status: "executing" });
    const client = createClient({ handle });
    const pending = queueReaderEmail({
      client,
      email: createEmail(),
      emailAccountId: "account",
      messageIds: ["message"],
      online: true,
      settlementTimeoutMs: 1000,
      threadId: "thread",
    });
    await vi.waitFor(() => expect(handle.subscribe).toHaveBeenCalled());
    handle.set({ status: "succeeded" });
    await expect(pending).resolves.toEqual({
      messageId: "",
      status: "sent",
      threadId: "thread",
    });
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("reports where the sent copy landed", async () => {
    const handle = createHandle({ status: "executing" });
    const client = createClient({ handle });
    const pending = queueReaderEmail({
      client,
      email: createEmail(),
      emailAccountId: "account",
      messageIds: [],
      online: true,
      settlementTimeoutMs: 1000,
      threadId: "local-compose-id",
    });
    await vi.waitFor(() => expect(handle.subscribe).toHaveBeenCalled());
    handle.set({
      status: "succeeded",
      sentMessage: { messageId: "sent-1", conversationId: "thread-1" },
    });
    await expect(pending).resolves.toEqual({
      messageId: "sent-1",
      status: "sent",
      threadId: "thread-1",
    });
  });

  it("does not turn an uncertain delivery into an automatic retry", async () => {
    const client = createClient({
      handle: createHandle({ status: "uncertain" }),
    });
    await expect(
      queueReaderEmail({
        client,
        email: createEmail(),
        emailAccountId: "account",
        messageIds: ["message"],
        online: true,
        threadId: "thread",
      }),
    ).resolves.toEqual({
      ownsNotification: true,
      status: "uncertain",
      threadId: "thread",
    });
  });

  it.each([
    "failed",
    "cancelled",
    "succeeded",
  ] as const)("only cleans up delivered replies after held send settles as %s", async (status) => {
    const result = await waitForReaderEmailSettlement({
      client: createClient({ handle: createHandle({ status }) }),
      accountId: "account",
      mutationId: "mutation",
      threadId: "thread",
    });
    expect(shouldClearAfterDelivery(result.status)).toBe(
      status === "succeeded",
    );
  });

  it("returns the persisted terminal failure", async () => {
    const client = createClient({
      handle: createHandle({
        status: "failed",
        error: { code: "Provider rejected the email", retryable: false },
      }),
    });
    await expect(
      queueReaderEmail({
        client,
        email: createEmail(),
        emailAccountId: "account",
        messageIds: ["message"],
        online: true,
        threadId: "thread",
      }),
    ).resolves.toEqual({
      error: "Provider rejected the email",
      ownsNotification: true,
      status: "failed",
    });
  });

  it("holds an online send so undo can cancel it before delivery", async () => {
    const onQueued = vi.fn();
    const client = createClient();
    const before = Date.now();

    const outcome = await queueReaderEmail({
      client,
      email: createEmail(),
      emailAccountId: "account",
      holdForUndo: true,
      messageIds: ["message"],
      mutationId: "mutation",
      onQueued,
      online: true,
      threadId: "thread",
    });
    const after = Date.now();

    expect(outcome).toMatchObject({
      mutationId: "mutation",
      status: "held",
      threadId: "thread",
    });
    if (outcome.status !== "held") throw new Error("expected held");
    expect(outcome.holdUntil).toBeGreaterThanOrEqual(
      before + UNDO_SEND_DELAY_MS,
    );
    expect(outcome.holdUntil).toBeLessThanOrEqual(after + UNDO_SEND_DELAY_MS);
    expect(client.submitSend).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: "mutation",
        notBeforeMs: outcome.holdUntil,
      }),
    );
    expect(onQueued).toHaveBeenCalledExactlyOnceWith("mutation");
    expect(client.observeOperation).not.toHaveBeenCalled();
  });

  it("still holds when submitSend outlasts the original undo window", async () => {
    const client = createClient();
    client.submitSend.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { status: "queued" };
    });

    const outcome = await queueReaderEmail({
      client,
      email: createEmail(),
      emailAccountId: "account",
      holdForUndo: true,
      messageIds: ["message"],
      mutationId: "mutation",
      online: true,
      threadId: "thread",
    });

    expect(outcome).toMatchObject({
      mutationId: "mutation",
      status: "held",
      threadId: "thread",
    });
    if (outcome.status !== "held") throw new Error("expected held");
    expect(outcome.holdUntil).toBeGreaterThan(Date.now());
    expect(client.submitSend).toHaveBeenCalledWith(
      expect.objectContaining({
        notBeforeMs: outcome.holdUntil,
      }),
    );
    expect(client.observeOperation).not.toHaveBeenCalled();
  });

  it("explains when the queued email is waiting for account reconnection", async () => {
    const client = createClient({
      handle: createHandle({ status: "blocked_auth" }),
    });
    await expect(
      queueReaderEmail({
        client,
        email: createEmail(),
        emailAccountId: "account",
        messageIds: ["message"],
        online: true,
        threadId: "thread",
      }),
    ).resolves.toEqual({
      reason: "blocked_auth",
      status: "queued",
      threadId: "thread",
    });
  });

  it.each([
    "succeeded",
    "cancelled",
  ] as const)("observes %s after timeout while undo hangs", async (status) => {
    vi.useFakeTimers();
    try {
      const handle = createHandle({ status: "queued" });
      const result = waitForReaderEmailSettlement({
        client: createClient({ handle }),
        accountId: "account",
        mutationId: "mutation",
        threadId: "thread",
        settlementTimeoutMs: 100,
        pendingCancellation: () => new Promise(() => {}),
      });
      await vi.advanceTimersByTimeAsync(101);
      handle.set({ status });
      expect(await result).toMatchObject({
        status: status === "succeeded" ? "sent" : "cancelled",
      });
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps polling through an unavailable cancellation response", async () => {
    vi.useFakeTimers();
    try {
      const handle = createHandle({ status: "queued" });
      const result = waitForReaderEmailSettlement({
        client: createClient({ handle }),
        accountId: "account",
        mutationId: "mutation",
        threadId: "thread",
        settlementTimeoutMs: 100,
        pendingCancellation: () => Promise.resolve(false),
      });
      await vi.advanceTimersByTimeAsync(101);
      handle.set({ status: "cancelled" });
      expect(await result).toEqual({ status: "cancelled" });
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the observer without deciding delivery if neither source answers", async () => {
    vi.useFakeTimers();
    try {
      const handle = createHandle({ status: "queued" });
      const result = waitForReaderEmailSettlement({
        client: createClient({ handle }),
        accountId: "account",
        mutationId: "mutation",
        threadId: "thread",
        settlementTimeoutMs: 100,
        pendingCancellation: () => new Promise(() => {}),
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await result).toMatchObject({
        status: "queued",
        reason: "pending",
      });
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a slow online send queued instead of resubmitting it", async () => {
    vi.useFakeTimers();
    const client = createClient({
      handle: createHandle({ status: "queued" }),
    });
    const pending = queueReaderEmail({
      client,
      email: createEmail(),
      emailAccountId: "account",
      messageIds: ["message"],
      online: true,
      settlementTimeoutMs: 100,
      threadId: "thread",
    });
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toEqual({
      reason: "pending",
      status: "queued",
      threadId: "thread",
    });
    vi.useRealTimers();
  });
});

function createEmail() {
  return {
    messageHtml: "<p>Hello</p>",
    subject: "Re: Hello",
    to: "person@example.com",
  };
}

function createClient(options?: { handle?: ReturnType<typeof createHandle> }) {
  return {
    observeOperation: vi.fn(() => options?.handle ?? createHandle()),
    saveDraft: vi.fn().mockResolvedValue({
      status: "saved",
      draftRevision: 1,
    }),
    readDraft: vi.fn().mockResolvedValue({ status: "missing" }),
    submitSend: vi.fn().mockResolvedValue({ status: "queued" }),
  } as {
    observeOperation: ReturnType<typeof vi.fn>;
    saveDraft: ReturnType<typeof vi.fn>;
    readDraft: ReturnType<typeof vi.fn>;
    submitSend: ReturnType<typeof vi.fn>;
  } & import("@inboxzero/mail-core/engine").MailClient;
}

function createHandle(initial?: Partial<OperationState>) {
  let listener: (() => void) | undefined;
  let data: OperationState | null = initial ? operationState(initial) : null;
  const handle: QueryHandle<OperationState> & {
    set: (next: Partial<OperationState>) => void;
    subscribe: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  } = {
    getSnapshot: () => ({
      status: data ? "ready" : "loading",
      revision: null,
      data,
      refreshing: false,
      error: null,
    }),
    subscribe: vi.fn((next: () => void) => {
      listener = next;
      return vi.fn();
    }),
    close: vi.fn(),
    set(next) {
      data = operationState(next);
      listener?.();
    },
  };
  return handle;
}

function operationState(partial: Partial<OperationState>): OperationState {
  return {
    key: { accountId: "account", operationId: "mutation" },
    status: "queued",
    authority: "backend",
    attempts: 0,
    nextAttemptAtMs: null,
    error: null,
    ...partial,
  };
}
