import { afterEach, describe, expect, it, vi } from "vitest";
import type { MailClient } from "@inboxzero/mail-core/engine";
import type { QueryHandle, QuerySnapshot } from "@inboxzero/mail-core/queries";
import {
  bindTabMailOwner,
  createBroadcastTabBus,
  createTabFollowerClient,
  disposeTabFollowerClient,
  type TabMailBus,
  type TabMailMessage,
} from "./tab-channel";

describe("mail engine tab channel", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("lets a follower subscribe and submit through the owner", async () => {
    const bus = createMemoryTabBus();
    const submitted: string[] = [];
    const owner = stubClient({
      onSubmit(commandId) {
        submitted.push(commandId);
      },
    });
    bindTabMailOwner({ client: owner, bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    const handle = follower.observeMailbox({
      accountIds: ["acc-1"],
      predicate: { kind: "role", role: "inbox" },
      order: "newest_first",
      pageSize: 25,
      after: null,
    });
    await waitFor(() => handle.getSnapshot().status === "ready");
    expect(handle.getSnapshot().data?.counts.matchingConversations).toBe(1);
    const admission = await follower.submitMetadata({
      accountId: "acc-1",
      commandId: "archive-tab",
      targets: [{ accountId: "acc-1", messageId: "m1" }],
      change: { kind: "archive" },
    });
    expect(admission.status).toBe("queued");
    expect(submitted).toEqual(["archive-tab"]);
    handle.close();
  });

  it("restores existing subscriptions when a new leader takes over", async () => {
    const bus = createMemoryTabBus();
    const stop = bindTabMailOwner({ client: stubClient({}), bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    const handle = follower.observeMailbox({
      accountIds: ["acc-1"],
      predicate: { kind: "role", role: "inbox" },
      order: "newest_first",
      pageSize: 25,
      after: null,
    });
    await waitFor(() => handle.getSnapshot().status === "ready");
    stop();
    const next = stubClient({});
    const observe = vi.spyOn(next, "observeMailbox");
    const stopNext = bindTabMailOwner({ client: next, bus });
    bus.post({ type: "ready" });
    await waitFor(() => observe.mock.calls.length > 0);
    expect(observe).toHaveBeenCalledOnce();
    expect(handle.getSnapshot().status).toBe("ready");
    handle.close();
    disposeTabFollowerClient(follower);
    stopNext();
  });

  it("does not rebuild subscriptions when another follower joins the same owner", () => {
    const bus = createMemoryTabBus();
    const owner = stubClient({});
    const observe = vi.spyOn(owner, "observeMailbox");
    const stop = bindTabMailOwner({ client: owner, bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    const handle = follower.observeMailbox({
      accountIds: ["acc-1"],
      predicate: { kind: "role", role: "inbox" },
      order: "newest_first",
      pageSize: 25,
      after: null,
    });
    bus.post({ type: "hello", accountId: "acc-1" });
    expect(observe).toHaveBeenCalledOnce();
    handle.close();
    disposeTabFollowerClient(follower);
    stop();
  });

  it("forwards local contact suggestions from a follower tab to the owner", async () => {
    const bus = createMemoryTabBus();
    bindTabMailOwner({ client: stubClient({ onSubmit() {} }), bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });

    await expect(
      follower.queryContactSuggestions?.({
        accountId: "acc-1",
        ownAddresses: [],
        excludeEmails: [],
        query: "ada",
      }),
    ).resolves.toEqual([{ emailAddress: "ada@example.com", name: "Ada" }]);
  });

  it("does not throw when posting to a closed BroadcastChannel", () => {
    const channel = {
      postMessage() {
        throw new DOMException("Channel is closed", "InvalidStateError");
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as BroadcastChannel;
    const bus = createBroadcastTabBus(channel);
    expect(() => bus.post({ type: "hello", accountId: "acc-1" })).not.toThrow();
  });

  it("rejects in-flight follower calls after dispose", async () => {
    const bus = createMemoryTabBus();
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    const pending = follower.getDiagnostics("acc-1");
    disposeTabFollowerClient(follower);
    await expect(pending).rejects.toThrow("channel_closed");
  });

  it("lets one owner serve a second account after the follower announces it", async () => {
    const bus = createMemoryTabBus();
    const ensuredAccounts: string[] = [];
    bindTabMailOwner({
      client: stubClient({ onSubmit() {} }),
      bus,
      ensureAccount: async (account) => {
        ensuredAccounts.push(account.accountId);
      },
    });
    const follower = createTabFollowerClient({
      accountId: "acc-2",
      provider: "microsoft",
      bus,
    });

    await waitFor(() => ensuredAccounts.includes("acc-2"));
    expect(ensuredAccounts).toContain("acc-2");
    await expect(follower.getDiagnostics("acc-2")).resolves.toMatchObject({
      connection: "ready",
    });
  });

  it("rejects load more when the owner cannot serve a mailbox window", async () => {
    const bus = createMemoryTabBus();
    bindTabMailOwner({ client: stubClient({ onSubmit() {} }), bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    const handle = follower.observeMailboxWindow?.({
      accountIds: ["acc-1"],
      predicate: { kind: "role", role: "inbox" },
      order: "newest_first",
      pageSize: 25,
      after: null,
    });

    await waitFor(() => handle?.getSnapshot().status === "ready");
    await expect(handle?.loadMore()).rejects.toThrow(
      "mailbox_window_unavailable",
    );
  });

  it("re-announces a follower when the owner becomes ready after a cold start", async () => {
    const bus = createMemoryTabBus();
    const follower = createTabFollowerClient({
      accountId: "acc-2",
      provider: "microsoft",
      bus,
    });
    const ensuredAccounts: string[] = [];

    bindTabMailOwner({
      client: stubClient({ onSubmit() {} }),
      bus,
      ensureAccount: async (account) => {
        ensuredAccounts.push(account.accountId);
      },
    });
    bus.post({ type: "ready" });

    await waitFor(() => ensuredAccounts.includes("acc-2"));
    expect(ensuredAccounts).toContain("acc-2");
    await expect(follower.getDiagnostics("acc-2")).resolves.toMatchObject({
      connection: "ready",
    });
  });

  it("does not ask the owner to release deferred sends while offline", async () => {
    const bus = createMemoryTabBus();
    const syncs: string[][] = [];
    const owner = stubClient({
      onRequestSync(accountIds) {
        syncs.push(accountIds);
      },
    });
    bindTabMailOwner({ client: owner, bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    vi.stubGlobal("navigator", { onLine: false });
    await expect(follower.requestSync(["acc-1"])).resolves.toEqual({
      status: "scheduled",
    });
    expect(syncs).toEqual([]);
    disposeTabFollowerClient(follower);
  });

  it("does not announce ownership after the owner is stopped while ensureAccount is in flight", async () => {
    const bus = createMemoryTabBus();
    let finishEnsure!: () => void;
    const stop = bindTabMailOwner({
      client: stubClient({}),
      bus,
      ensureAccount: () =>
        new Promise<void>((resolve) => {
          finishEnsure = resolve;
        }),
    });
    const postedOwners: string[] = [];
    const unsubscribe = bus.subscribe((message) => {
      if (message.type === "owner") postedOwners.push(message.ownerId);
    });
    bus.post({ type: "hello", accountId: "acc-1", provider: "google" });
    stop();
    finishEnsure();
    await Promise.resolve();
    await Promise.resolve();
    expect(postedOwners).toEqual([]);
    unsubscribe();
  });

  it("unobserves active handles on the owner when a follower is disposed", async () => {
    const bus = createMemoryTabBus();
    const closed = vi.fn();
    const owner = stubClient({});
    const baseObserve = owner.observeMailbox.bind(owner);
    owner.observeMailbox = (query) => {
      const handle = baseObserve(query);
      return {
        ...handle,
        close: () => {
          closed();
          handle.close();
        },
      };
    };
    const stop = bindTabMailOwner({ client: owner, bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    const handle = follower.observeMailbox({
      accountIds: ["acc-1"],
      predicate: { kind: "role", role: "inbox" },
      order: "newest_first",
      pageSize: 25,
      after: null,
    });
    await waitFor(() => handle.getSnapshot().status === "ready");
    disposeTabFollowerClient(follower);
    expect(closed).toHaveBeenCalledOnce();
    stop();
  });

  it("rejects new calls immediately after a follower is disposed", async () => {
    const bus = createMemoryTabBus();
    const stop = bindTabMailOwner({ client: stubClient({}), bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    disposeTabFollowerClient(follower);
    await expect(follower.getDiagnostics("acc-1")).rejects.toThrow(
      "channel_closed",
    );
    stop();
  });

  it("rejects in-flight calls to the previous owner when a new owner takes over", async () => {
    const bus = createMemoryTabBus();
    const stalledOwner = stubClient({});
    stalledOwner.getDiagnostics = () => new Promise(() => {});
    const stopFirst = bindTabMailOwner({ client: stalledOwner, bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });

    const inFlight = follower.getDiagnostics("acc-1");
    stopFirst();

    const nextOwner = stubClient({});
    const stopSecond = bindTabMailOwner({ client: nextOwner, bus });
    bus.post({ type: "ready" });

    await expect(inFlight).rejects.toThrow("owner_changed");
    await expect(follower.getDiagnostics("acc-1")).resolves.toMatchObject({
      connection: "ready",
    });
    disposeTabFollowerClient(follower);
    stopSecond();
  });

  it("ignores delayed snapshots from a previous owner after handover", async () => {
    const bus = createMemoryTabBus();
    let oldOwnerId = "";
    let handleId = "";
    const unsubscribeSpy = bus.subscribe((message) => {
      if (message.type === "owner" && !oldOwnerId) oldOwnerId = message.ownerId;
      if (message.type === "observe" && !handleId) handleId = message.handleId;
    });
    const stopFirst = bindTabMailOwner({ client: stubClient({}), bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    const handle = follower.observeMailbox({
      accountIds: ["acc-1"],
      predicate: { kind: "role", role: "inbox" },
      order: "newest_first",
      pageSize: 25,
      after: null,
    });
    await waitFor(() => handle.getSnapshot().status === "ready");
    stopFirst();

    const nextClient = stubClient({});
    const freshSnapshot: QuerySnapshot<unknown> = {
      status: "ready",
      revision: { databaseEpoch: "e2", sequence: 2 },
      data: {
        conversations: [],
        counts: { matchingConversations: 9, unreadConversations: 9 },
        coverage: [],
        nextPage: null,
      },
      refreshing: false,
      error: null,
    };
    nextClient.observeMailbox = () => ({
      getSnapshot: () => freshSnapshot as never,
      subscribe: () => () => {},
      close: () => {},
    });
    const stopSecond = bindTabMailOwner({ client: nextClient, bus });
    bus.post({ type: "ready" });
    await waitFor(
      () => handle.getSnapshot().data?.counts.matchingConversations === 9,
    );

    bus.post({
      type: "snapshot",
      ownerId: oldOwnerId,
      handleId,
      snapshot: {
        status: "ready",
        revision: { databaseEpoch: "e", sequence: 1 },
        data: {
          conversations: [],
          counts: { matchingConversations: 1, unreadConversations: 1 },
          coverage: [],
          nextPage: null,
        },
        refreshing: false,
        error: null,
      },
    });

    expect(handle.getSnapshot().data?.counts.matchingConversations).toBe(9);
    unsubscribeSpy();
    handle.close();
    disposeTabFollowerClient(follower);
    stopSecond();
  });

  it("ignores calls targeted to a newer owner when two owners overlap on the bus", async () => {
    const bus = createMemoryTabBus();
    const firstCalls: string[] = [];
    const secondCalls: string[] = [];
    const firstOwner = stubClient({
      onSubmit(commandId) {
        firstCalls.push(commandId);
      },
    });
    const secondOwner = stubClient({
      onSubmit(commandId) {
        secondCalls.push(commandId);
      },
    });
    const stopFirst = bindTabMailOwner({ client: firstOwner, bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    const stopSecond = bindTabMailOwner({ client: secondOwner, bus });
    bus.post({ type: "ready" });

    await follower.submitMetadata({
      accountId: "acc-1",
      commandId: "cmd-new-owner",
      targets: [{ accountId: "acc-1", messageId: "m1" }],
      change: { kind: "archive" },
    });

    expect(secondCalls).toEqual(["cmd-new-owner"]);
    expect(firstCalls).toEqual([]);
    disposeTabFollowerClient(follower);
    stopFirst();
    stopSecond();
  });

  it("accepts unfenced messages from mixed-version tabs during rolling deploys", async () => {
    const bus = createMemoryTabBus();
    const submitted: string[] = [];
    const stop = bindTabMailOwner({
      client: stubClient({
        onSubmit(commandId) {
          submitted.push(commandId);
        },
      }),
      bus,
    });
    const replies: Array<{ type: string; id?: string }> = [];
    const unsubscribe = bus.subscribe((message) => {
      if (message.type === "ok") replies.push(message);
    });
    bus.post({
      type: "call",
      id: "legacy-call",
      accountId: "acc-1",
      method: "submitMetadata",
      args: [
        {
          accountId: "acc-1",
          commandId: "legacy-cmd",
          targets: [{ accountId: "acc-1", messageId: "m1" }],
          change: { kind: "archive" },
        },
      ],
    });
    await waitFor(() => replies.some((reply) => reply.id === "legacy-call"));
    expect(replies.some((reply) => reply.id === "legacy-call")).toBe(true);
    expect(submitted).toEqual(["legacy-cmd"]);
    unsubscribe();
    stop();
  });

  it("ignores delayed unfenced snapshots from a retiring legacy owner after handover to a fenced owner", async () => {
    const bus = createMemoryTabBus();
    let handleId = "";
    const unsubscribeSpy = bus.subscribe((message) => {
      if (message.type === "observe" && !handleId) handleId = message.handleId;
    });
    const stopNext = bindTabMailOwner({ client: stubClient({}), bus });
    const follower = createTabFollowerClient({ accountId: "acc-1", bus });
    const handle = follower.observeMailbox({
      accountIds: ["acc-1"],
      predicate: { kind: "role", role: "inbox" },
      order: "newest_first",
      pageSize: 25,
      after: null,
    });
    await waitFor(() => handle.getSnapshot().status === "ready");
    bus.post({
      type: "snapshot",
      ownerId: undefined as unknown as string,
      handleId,
      snapshot: {
        status: "ready",
        revision: { databaseEpoch: "legacy", sequence: 0 },
        data: {
          conversations: [],
          counts: { matchingConversations: 99, unreadConversations: 99 },
          coverage: [],
          nextPage: null,
        },
        refreshing: false,
        error: null,
      },
    });
    expect(handle.getSnapshot().data?.counts.matchingConversations).toBe(1);
    unsubscribeSpy();
    handle.close();
    disposeTabFollowerClient(follower);
    stopNext();
  });
});

function createMemoryTabBus(): TabMailBus {
  const listeners = new Set<(message: TabMailMessage) => void>();
  return {
    post(message) {
      for (const listener of [...listeners]) listener(message);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function stubClient(input: {
  onSubmit?: (commandId: string) => void;
  onRequestSync?: (accountIds: string[]) => void;
}): MailClient {
  const snapshot: QuerySnapshot<{
    conversations: unknown[];
    counts: { matchingConversations: number; unreadConversations: number };
    coverage: unknown[];
    nextPage: null;
  }> = {
    status: "ready",
    revision: { databaseEpoch: "e", sequence: 1 },
    data: {
      conversations: [],
      counts: { matchingConversations: 1, unreadConversations: 1 },
      coverage: [],
      nextPage: null,
    },
    refreshing: false,
    error: null,
  };
  function handle<T>(value: QuerySnapshot<T>): QueryHandle<T> {
    const listeners = new Set<() => void>();
    return {
      getSnapshot: () => value,
      subscribe: (listener) => {
        listeners.add(listener);
        queueMicrotask(listener);
        return () => listeners.delete(listener);
      },
      close: () => listeners.clear(),
    };
  }
  return {
    observeMailbox: () => handle(snapshot as never),
    observeMailboxCounts: () => handle(snapshot as never),
    observeConversation: () => handle(snapshot as never),
    observeOperation: () => handle(snapshot as never),
    async submitMetadata(command) {
      input.onSubmit?.(command.commandId);
      return {
        status: "queued",
        operation: {
          accountId: command.accountId,
          operationId: command.commandId,
        },
        revision: { databaseEpoch: "e", sequence: 2 },
      };
    },
    async submitConversations() {
      return { status: "rejected", code: "unsupported" };
    },
    async saveDraft() {
      return { status: "rejected", code: "invalid" };
    },
    async readDraft() {
      return { status: "missing" };
    },
    async listDrafts() {
      return [];
    },
    async submitSend() {
      return { status: "rejected", code: "unsupported" };
    },
    async cancelOperation() {
      return { status: "not_found" };
    },
    async requestSync(accountIds) {
      input.onRequestSync?.(accountIds);
      return { status: "scheduled" };
    },
    async ensureMessageContent() {
      return { status: "scheduled" };
    },
    async getDiagnostics() {
      return {
        accountId: "acc-1",
        revision: { databaseEpoch: "e", sequence: 1 },
        connection: "ready",
        coverage: [],
        pendingOperations: 0,
        uncertainOperations: 0,
        pendingJobs: 0,
        oldestPendingAtMs: null,
        commands: [],
      };
    },
    async purgeAccount() {
      return { databaseEpoch: "e", sequence: 1 };
    },
    async retainAccounts() {},
    async queryContactSuggestions() {
      return [{ emailAddress: "ada@example.com", name: "Ada" }];
    },
  };
}

async function waitFor(match: () => boolean) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (match()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
