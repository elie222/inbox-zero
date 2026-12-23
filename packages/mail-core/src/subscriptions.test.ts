import { describe, expect, it } from "vitest";
import { createQueryRegistry } from "./subscriptions";

describe("query subscriptions", () => {
  it("publishes a later refresh and ignores a stale in-flight result", async () => {
    const registry = createQueryRegistry();
    const requests: Array<ReturnType<typeof deferredSnapshot>> = [];
    const handle = registry.observe("inbox", () => {
      const request = deferredSnapshot();
      requests.push(request);
      return request.promise;
    });
    await Promise.resolve();
    expect(requests).toHaveLength(1);
    const refresh = registry.refreshKey("inbox");
    requests[0].resolve({
      revision: { databaseEpoch: "db", sequence: 1 },
      data: "first",
    });
    await waitFor(() => requests.length === 2);
    requests[1].resolve({
      revision: { databaseEpoch: "db", sequence: 2 },
      data: "after archive",
    });
    await refresh;
    expect(handle.getSnapshot().data).toBe("after archive");
    registry.closeAll();
  });

  it("coalesces overlapping refreshes into one follow-up load", async () => {
    const registry = createQueryRegistry();
    const requests: Array<ReturnType<typeof deferredSnapshot>> = [];
    const handle = registry.observe("inbox", () => {
      const request = deferredSnapshot();
      requests.push(request);
      return request.promise;
    });
    await Promise.resolve();
    const first = registry.refreshKey("inbox");
    const second = registry.refreshKey("inbox");
    expect(requests).toHaveLength(1);
    requests[0].resolve({
      revision: { databaseEpoch: "db", sequence: 1 },
      data: "first",
    });
    await waitFor(() => requests.length === 2);
    requests[1].resolve({
      revision: { databaseEpoch: "db", sequence: 2 },
      data: "second",
    });
    await first;
    await second;
    expect(requests).toHaveLength(2);
    expect(handle.getSnapshot().data).toBe("second");
    registry.closeAll();
  });

  it("publishes fresh evidence for revision-sensitive queries with unchanged data", async () => {
    const registry = createQueryRegistry();
    let sequence = 1;
    const handle = registry.observe(
      "membership",
      async () => ({
        revision: { databaseEpoch: "db", sequence },
        data: { matchedMessageIds: ["middle"] },
      }),
      ["account"],
      "thread",
      { publishRevisionChanges: true },
    );
    await waitFor(() => handle.getSnapshot().status === "ready");
    sequence++;
    await registry.refreshAccount("account");
    expect(handle.getSnapshot().revision?.sequence).toBe(2);
    handle.close();
  });

  it("does not notify listeners when a later revision returns the same data", async () => {
    const registry = createQueryRegistry();
    let sequence = 0;
    const handle = registry.observe("inbox", async () => ({
      revision: { databaseEpoch: "db", sequence: ++sequence },
      data: { conversations: ["c1"] },
    }));
    await waitFor(() => handle.getSnapshot().status === "ready");
    let notifications = 0;
    handle.subscribe(() => {
      notifications += 1;
    });
    await registry.refreshAll();
    expect(notifications).toBe(0);

    const joined = registry.observe("inbox", async () => ({
      revision: { databaseEpoch: "db", sequence: ++sequence },
      data: { conversations: ["c1"] },
    }));
    await waitFor(() => joined.getSnapshot().status === "ready");
    expect(joined.getSnapshot().data).toEqual({ conversations: ["c1"] });
    expect(notifications).toBe(0);
    registry.closeAll();
  });

  it("starts a joining observer from the group's ready snapshot and keeps it live", async () => {
    const registry = createQueryRegistry();
    const requests: Array<ReturnType<typeof deferredSnapshot>> = [];
    const load = () => {
      const request = deferredSnapshot();
      requests.push(request);
      return request.promise;
    };
    const first = registry.observe("conversation", load);
    requests[0].resolve({
      revision: { databaseEpoch: "db", sequence: 1 },
      data: "warm",
    });
    await waitFor(() => first.getSnapshot().status === "ready");

    const joined = registry.observe("conversation", load);
    expect(joined.getSnapshot()).toMatchObject({
      status: "ready",
      data: "warm",
    });

    await waitFor(() => requests.length === 2);
    requests[1].resolve({
      revision: { databaseEpoch: "db", sequence: 2 },
      data: "updated",
    });
    await waitFor(() => joined.getSnapshot().data === "updated");
    expect(first.getSnapshot().data).toBe("updated");
    registry.closeAll();
  });

  it("starts a new observer loading once the group has been released", async () => {
    const registry = createQueryRegistry();
    const first = registry.observe("conversation", async () => ({
      revision: { databaseEpoch: "db", sequence: 1 },
      data: "warm",
    }));
    await waitFor(() => first.getSnapshot().status === "ready");
    first.close();

    const next = registry.observe("conversation", async () => ({
      revision: { databaseEpoch: "db", sequence: 1 },
      data: "warm",
    }));
    expect(next.getSnapshot().status).toBe("loading");
    registry.closeAll();
  });

  it("starts a new observer loading rather than in error after a failed refresh", async () => {
    const registry = createQueryRegistry();
    let fail = false;
    const load = async () => {
      if (fail) throw new Error("unavailable");
      return { revision: { databaseEpoch: "db", sequence: 1 }, data: "warm" };
    };
    const first = registry.observe("conversation", load);
    await waitFor(() => first.getSnapshot().status === "ready");
    fail = true;
    await registry.refreshAll();
    expect(first.getSnapshot().status).toBe("error");

    const next = registry.observe("conversation", load);
    expect(next.getSnapshot().status).toBe("loading");
    registry.closeAll();
  });

  it("publishes updated query data when the database revision is unchanged", async () => {
    const registry = createQueryRegistry();
    const requests: Array<ReturnType<typeof deferredSnapshot>> = [];
    const handle = registry.observe("inbox", () => {
      const request = deferredSnapshot();
      requests.push(request);
      return request.promise;
    });
    requests[0].resolve({
      revision: { databaseEpoch: "db", sequence: 1 },
      data: "loading",
    });
    await waitFor(() => handle.getSnapshot().status === "ready");
    let notifications = 0;
    handle.subscribe(() => {
      notifications += 1;
    });
    const refresh = registry.refreshKey("inbox");
    await waitFor(() => requests.length === 2);
    requests[1].resolve({
      revision: { databaseEpoch: "db", sequence: 1 },
      data: "ready",
    });
    await refresh;
    expect(notifications).toBe(1);
    expect(handle.getSnapshot().data).toBe("ready");
    registry.closeAll();
  });

  it("refreshes only queries scoped to the affected account", async () => {
    const registry = createQueryRegistry();
    let loadsA = 0;
    let loadsB = 0;
    let loadsBoth = 0;
    const handleA = registry.observe(
      "mailbox:a",
      async () => ({
        revision: { databaseEpoch: "db", sequence: ++loadsA },
        data: `a-${loadsA}`,
      }),
      ["acct-a"],
    );
    const handleB = registry.observe(
      "mailbox:b",
      async () => ({
        revision: { databaseEpoch: "db", sequence: ++loadsB },
        data: `b-${loadsB}`,
      }),
      ["acct-b"],
    );
    const handleBoth = registry.observe(
      "mailbox:both",
      async () => ({
        revision: { databaseEpoch: "db", sequence: ++loadsBoth },
        data: `both-${loadsBoth}`,
      }),
      ["acct-a", "acct-b"],
    );
    await waitFor(
      () =>
        handleA.getSnapshot().status === "ready" &&
        handleB.getSnapshot().status === "ready" &&
        handleBoth.getSnapshot().status === "ready",
    );
    expect([loadsA, loadsB, loadsBoth]).toEqual([1, 1, 1]);

    await registry.refreshAccount("acct-b");
    expect([loadsA, loadsB, loadsBoth]).toEqual([1, 2, 2]);

    await registry.refreshAccounts(["acct-a"]);
    expect([loadsA, loadsB, loadsBoth]).toEqual([2, 2, 3]);
    registry.closeAll();
  });

  it("skips untouched conversation observers when conversationIds are scoped", async () => {
    const registry = createQueryRegistry();
    let loadsMailbox = 0;
    let loadsConv1 = 0;
    let loadsConv2 = 0;
    const mailbox = registry.observe(
      "mailbox:a",
      async () => ({
        revision: { databaseEpoch: "db", sequence: ++loadsMailbox },
        data: `m-${loadsMailbox}`,
      }),
      ["acct-a"],
    );
    const conv1 = registry.observe(
      "conversation:acct-a:c1",
      async () => ({
        revision: { databaseEpoch: "db", sequence: ++loadsConv1 },
        data: `c1-${loadsConv1}`,
      }),
      ["acct-a"],
      "c1",
    );
    const conv2 = registry.observe(
      "conversation:acct-a:c2",
      async () => ({
        revision: { databaseEpoch: "db", sequence: ++loadsConv2 },
        data: `c2-${loadsConv2}`,
      }),
      ["acct-a"],
      "c2",
    );
    await waitFor(
      () =>
        mailbox.getSnapshot().status === "ready" &&
        conv1.getSnapshot().status === "ready" &&
        conv2.getSnapshot().status === "ready",
    );
    expect([loadsMailbox, loadsConv1, loadsConv2]).toEqual([1, 1, 1]);

    await registry.refreshAccount("acct-a", {
      conversationIds: new Set(["c2"]),
    });
    expect([loadsMailbox, loadsConv1, loadsConv2]).toEqual([2, 1, 2]);
    registry.closeAll();
  });

  it("never starts overlapping loads when a refresh is triggered from an in-flight load's continuation while a follow-up is queued", async () => {
    const registry = createQueryRegistry();
    const requests: Array<ReturnType<typeof deferredSnapshot>> = [];
    let activeLoads = 0;
    let maxConcurrentLoads = 0;
    const handle = registry.observe("inbox", () => {
      activeLoads += 1;
      maxConcurrentLoads = Math.max(maxConcurrentLoads, activeLoads);
      const request = deferredSnapshot();
      requests.push(request);
      return request.promise.finally(() => {
        activeLoads -= 1;
      });
    });
    await waitFor(() => requests.length === 1);
    requests[0].resolve({
      revision: { databaseEpoch: "db", sequence: 1 },
      data: "initial",
    });
    await waitFor(() => handle.getSnapshot().status === "ready");

    // Start load #2 directly so we can attach a continuation before queuing follow-up #3.
    const load2 = registry.refreshKey("inbox");
    let triggeredFromContinuation: Promise<void> | undefined;
    const continuation = load2.then(() => {
      triggeredFromContinuation = registry.refreshKey("inbox");
    });
    const queuedFollowUp = registry.refreshKey("inbox");
    await waitFor(() => requests.length === 2);

    requests[1].resolve({
      revision: { databaseEpoch: "db", sequence: 2 },
      data: "second",
    });
    await continuation;
    await waitFor(() => requests.length === 3);
    expect(maxConcurrentLoads).toBe(1);

    requests[2].resolve({
      revision: { databaseEpoch: "db", sequence: 3 },
      data: "third",
    });
    await queuedFollowUp;
    expect(requests).toHaveLength(4);
    requests[3].resolve({
      revision: { databaseEpoch: "db", sequence: 4 },
      data: "fourth",
    });
    await triggeredFromContinuation;
    expect(maxConcurrentLoads).toBe(1);
    registry.closeAll();
  });

  it("skips listeners unsubscribed mid-publish", async () => {
    const registry = createQueryRegistry();
    const requests: Array<ReturnType<typeof deferredSnapshot>> = [];
    const handle = registry.observe("inbox", () => {
      const request = deferredSnapshot();
      requests.push(request);
      return request.promise;
    });
    let secondCalls = 0;
    let unsubSecond: () => void = () => undefined;
    handle.subscribe(() => {
      unsubSecond();
    });
    unsubSecond = handle.subscribe(() => {
      secondCalls += 1;
    });
    requests[0].resolve({
      revision: { databaseEpoch: "db", sequence: 1 },
      data: "first",
    });
    await waitFor(() => handle.getSnapshot().status === "ready");
    expect(secondCalls).toBe(0);
    registry.closeAll();
  });
});

function deferredSnapshot() {
  type Result = {
    revision: { databaseEpoch: string; sequence: number };
    data: string;
  };
  let resolve!: (value: Result) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Result>((resolveResult, rejectResult) => {
    resolve = resolveResult;
    reject = rejectResult;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("timed out waiting for subscription state");
}
