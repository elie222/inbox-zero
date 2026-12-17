import { setupI18n } from "@lingui/core";
import { describe, expect, it } from "vitest";
import {
  didUserMoveOnDuringAction,
  getComposeTargetMessageId,
  getActiveThreadIndex,
  getSearchFocus,
  groupThreadsByDate,
  getNextThreadAfterRemoval,
  planThreadCommand,
  getPreviousThreadAfterRemoval,
  getRemovedOpenThreadKey,
  shouldMoveToPreviousAfterRemoval,
  resolveThreadActionTargets,
  scrollElementIntoContainer,
  shouldPrefetchMoreThreads,
  THREAD_PREFETCH_REMAINING,
} from "./thread-list-behavior";

describe("getActiveThreadIndex", () => {
  it("uses the open reader instead of a stale row cursor", () => {
    expect(
      getActiveThreadIndex({
        threadIds: ["one", "two", "three"],
        focusedIndex: 0,
        openThreadId: "three",
      }),
    ).toBe(2);
  });

  it("uses the row cursor when the reader is closed", () => {
    expect(
      getActiveThreadIndex({
        threadIds: ["one", "two", "three"],
        focusedIndex: 1,
        openThreadId: null,
      }),
    ).toBe(1);
  });

  it("does not select an unrelated row when the open reader is missing", () => {
    expect(
      getActiveThreadIndex({
        threadIds: ["one", "two", "three"],
        focusedIndex: 1,
        openThreadId: "missing",
      }),
    ).toBe(-1);
  });
});

describe("planThreadCommand", () => {
  it("acts on the ticked rows over the open conversation by default", () => {
    expect(
      planThreadCommand({
        actionTargetKeys: ["ticked-1", "ticked-2"],
        hasSelection: true,
      }),
    ).toEqual({ ids: ["ticked-1", "ticked-2"], usesSelection: true });
  });

  it("acts only on explicit threads and leaves the selection alone", () => {
    // "Remind me then" on a date inside the open conversation, with rows
    // ticked in the list beside it.
    expect(
      planThreadCommand({
        actionTargetKeys: ["ticked-1", "ticked-2"],
        hasSelection: true,
        only: ["open-thread"],
      }),
    ).toEqual({ ids: ["open-thread"], usesSelection: false });
  });
});

describe("resolveThreadActionTargets", () => {
  it("targets an unlisted reader when no rows are checked", () => {
    expect(
      resolveThreadActionTargets({
        focusedKey: undefined,
        listTargets: [target("one", "account-1")],
        openTarget: target("missing", "account-1"),
        selectedKeys: [],
      }),
    ).toEqual([target("missing", "account-1")]);
  });

  it("limits selection toolbar actions to checked rows even with an unlisted reader", () => {
    const selected = target("one", "account-1");
    const context = {
      focusedKey: "one",
      listTargets: [selected],
      openTarget: target("missing", "account-2"),
    };
    expect(
      resolveThreadActionTargets({ ...context, selectedKeys: ["one"] }),
    ).toEqual([selected]);
    expect(
      resolveThreadActionTargets({ ...context, selectedKeys: ["gone"] }),
    ).toEqual([]);
  });

  it("preserves row selection when a listed reader is open", () => {
    expect(
      resolveThreadActionTargets({
        focusedKey: "two",
        listTargets: [target("one", "account-1"), target("two", "account-1")],
        openTarget: target("two", "account-1"),
        selectedKeys: ["one", "two"],
      }),
    ).toEqual([target("one", "account-1"), target("two", "account-1")]);
  });

  it("drops selected rows that disappeared from the filtered list", () => {
    expect(
      resolveThreadActionTargets({
        focusedKey: "visible",
        listTargets: [target("visible", "account-1")],
        openTarget: undefined,
        selectedKeys: ["filtered", "visible"],
      }),
    ).toEqual([target("visible", "account-1")]);
  });

  it("retains account ownership for cross-account selections", () => {
    expect(
      resolveThreadActionTargets({
        focusedKey: "account-1:shared",
        listTargets: [
          target("account-1:shared", "account-1", "shared"),
          target("account-2:shared", "account-2", "shared"),
        ],
        openTarget: undefined,
        selectedKeys: ["account-1:shared", "account-2:shared"],
      }).map(({ key, selection }) => ({ key, selection })),
    ).toEqual([
      {
        key: "account-1:shared",
        selection: { emailAccountId: "account-1", threadId: "shared" },
      },
      {
        key: "account-2:shared",
        selection: { emailAccountId: "account-2", threadId: "shared" },
      },
    ]);
  });
});

describe("getNextThreadAfterRemoval", () => {
  it("advances to the next surviving thread", () => {
    expect(
      getNextThreadAfterRemoval({
        threadIds: ["one", "two", "three"],
        currentThreadId: "two",
        currentThreadIndex: 1,
        removedThreadIds: ["two"],
      }),
    ).toEqual({ id: "three", index: 1 });
  });

  it("skips other threads removed by the same action", () => {
    expect(
      getNextThreadAfterRemoval({
        threadIds: ["one", "two", "three", "four"],
        currentThreadId: "two",
        currentThreadIndex: 1,
        removedThreadIds: ["two", "three"],
      }),
    ).toEqual({ id: "four", index: 1 });
  });

  it("accounts for earlier threads removed by the same action", () => {
    expect(
      getNextThreadAfterRemoval({
        threadIds: ["one", "two", "three", "four"],
        currentThreadId: "three",
        currentThreadIndex: 2,
        removedThreadIds: ["one", "three"],
      }),
    ).toEqual({ id: "four", index: 1 });
  });

  it("falls back to the previous surviving thread at the end", () => {
    expect(
      getNextThreadAfterRemoval({
        threadIds: ["one", "two", "three"],
        currentThreadId: "three",
        currentThreadIndex: 2,
        removedThreadIds: ["two", "three"],
      }),
    ).toEqual({ id: "one", index: 0 });
  });

  it("uses the last known index when the open thread already left the list", () => {
    expect(
      getNextThreadAfterRemoval({
        threadIds: ["one", "three", "four"],
        currentThreadId: "two",
        currentThreadIndex: 1,
        removedThreadIds: ["two"],
      }),
    ).toEqual({ id: "three", index: 1 });
  });

  it("uses the previous thread when the missing open thread was last", () => {
    expect(
      getNextThreadAfterRemoval({
        threadIds: ["one", "two"],
        currentThreadId: "three",
        currentThreadIndex: 2,
        removedThreadIds: ["three"],
      }),
    ).toEqual({ id: "two", index: 1 });
  });

  it("closes the reader when every thread is removed", () => {
    expect(
      getNextThreadAfterRemoval({
        threadIds: ["one", "two"],
        currentThreadId: "one",
        currentThreadIndex: 0,
        removedThreadIds: ["one", "two"],
      }),
    ).toBeNull();
  });
});

describe("shouldPrefetchMoreThreads", () => {
  it("does not prefetch when there is no next page", () => {
    expect(
      shouldPrefetchMoreThreads({
        hasMore: false,
        isLoadingMore: false,
        focusedIndex: 49,
        threadCount: 50,
      }),
    ).toBe(false);
  });

  it("does not prefetch while a page is already loading", () => {
    expect(
      shouldPrefetchMoreThreads({
        hasMore: true,
        isLoadingMore: true,
        focusedIndex: 49,
        threadCount: 50,
      }),
    ).toBe(false);
  });

  it("does not prefetch an empty list", () => {
    expect(
      shouldPrefetchMoreThreads({
        hasMore: true,
        isLoadingMore: false,
        focusedIndex: 0,
        threadCount: 0,
      }),
    ).toBe(false);
  });

  it("does not prefetch when the cursor is still far from the end", () => {
    expect(
      shouldPrefetchMoreThreads({
        hasMore: true,
        isLoadingMore: false,
        focusedIndex: 0,
        threadCount: 50,
      }),
    ).toBe(false);
  });

  it("prefetches when the cursor enters the remaining-thread window", () => {
    expect(
      shouldPrefetchMoreThreads({
        hasMore: true,
        isLoadingMore: false,
        focusedIndex: 50 - THREAD_PREFETCH_REMAINING,
        threadCount: 50,
      }),
    ).toBe(true);
  });

  it("does not prefetch one row before the remaining-thread window", () => {
    expect(
      shouldPrefetchMoreThreads({
        hasMore: true,
        isLoadingMore: false,
        focusedIndex: 50 - THREAD_PREFETCH_REMAINING - 1,
        threadCount: 50,
      }),
    ).toBe(false);
  });

  it("prefetches when the list is shorter than the remaining-thread window", () => {
    expect(
      shouldPrefetchMoreThreads({
        hasMore: true,
        isLoadingMore: false,
        focusedIndex: 0,
        threadCount: 3,
      }),
    ).toBe(true);
  });
});

describe("scrollElementIntoContainer", () => {
  it("leaves a fully visible row where it is", () => {
    const container = createBox({ top: 100, bottom: 500, scrollTop: 80 });
    const element = createBox({ top: 180, bottom: 220 });

    scrollElementIntoContainer(container, element, 8);

    expect(container.scrollTop).toBe(80);
  });

  it("scrolls down just enough when the row sits below the fold", () => {
    const container = createBox({ top: 100, bottom: 500, scrollTop: 80 });
    const element = createBox({ top: 520, bottom: 560 });

    scrollElementIntoContainer(container, element, 8);

    expect(container.scrollTop).toBe(148);
  });

  it("scrolls up just enough when the row sits above the fold", () => {
    const container = createBox({ top: 100, bottom: 500, scrollTop: 80 });
    const element = createBox({ top: 60, bottom: 100 });

    scrollElementIntoContainer(container, element, 8);

    expect(container.scrollTop).toBe(32);
  });

  it("aligns to the top when the row is taller than the container", () => {
    const container = createBox({ top: 100, bottom: 200, scrollTop: 40 });
    const element = createBox({ top: 80, bottom: 260 });

    scrollElementIntoContainer(container, element, 8);

    expect(container.scrollTop).toBe(12);
  });
});

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("groupThreadsByDate", () => {
  const now = new Date("2025-09-05T12:00:00");

  it("groups consecutive threads under one heading and keeps list positions", () => {
    const groups = groupThreadsByDate(
      [
        createDatedThread("2025-09-05T11:00:00"),
        createDatedThread("2025-09-05T08:00:00"),
        createDatedThread("2025-09-04T18:00:00"),
        createDatedThread("2025-09-01T18:00:00"),
        createDatedThread("2025-08-30T18:00:00"),
        createDatedThread("2025-08-02T18:00:00"),
      ],
      i18n,
      now,
    );

    expect(
      groups.map((group) => ({
        label: group.label,
        startIndex: group.startIndex,
        count: group.threads.length,
      })),
    ).toEqual([
      { label: "Today", startIndex: 0, count: 2 },
      { label: "Yesterday", startIndex: 2, count: 1 },
      { label: "Last 7 days", startIndex: 3, count: 2 },
      { label: "August", startIndex: 5, count: 1 },
    ]);
  });

  it("dates a thread by its latest message", () => {
    const thread = {
      messages: [
        { internalDate: "2025-08-01T09:00:00" },
        { internalDate: "2025-09-05T09:00:00" },
      ],
    };

    expect(groupThreadsByDate([thread], i18n, now)[0].label).toBe("Today");
  });

  it("gives undated threads no heading instead of dating them now", () => {
    const groups = groupThreadsByDate(
      [
        createDatedThread("2025-09-05T11:00:00"),
        { messages: [{ internalDate: undefined }] },
        { messages: [{ internalDate: "not-a-date" }] },
      ],
      i18n,
      now,
    );

    expect(
      groups.map((group) => ({
        label: group.label,
        count: group.threads.length,
      })),
    ).toEqual([
      { label: "Today", count: 1 },
      { label: null, count: 2 },
    ]);
  });

  it("starts a new group when the list is not date-ordered", () => {
    const groups = groupThreadsByDate(
      [
        createDatedThread("2025-09-05T11:00:00"),
        createDatedThread("2025-09-04T11:00:00"),
        createDatedThread("2025-09-05T09:00:00"),
      ],
      i18n,
      now,
    );

    expect(groups.map((group) => group.label)).toEqual([
      "Today",
      "Yesterday",
      "Today",
    ]);
  });
});

describe("getSearchFocus", () => {
  it("retains the cached match through an empty refresh before provider results reorder it", () => {
    const cached = getSearchFocus({
      view: "query",
      focusedIndex: 0,
      orderedIds: ["cached"],
    });
    const refreshing = getSearchFocus({
      previous: cached,
      view: "query",
      focusedIndex: 0,
      orderedIds: [],
    });
    const provider = getSearchFocus({
      previous: refreshing,
      view: "query",
      focusedIndex: 0,
      orderedIds: ["new", "cached"],
    });
    expect(provider).toEqual({ view: "query", key: "cached", index: 1 });
  });
  it("keeps focus inside a shorter result set when the retained row disappears", () => {
    const focus = getSearchFocus({
      previous: { view: "query", key: "gone", index: 3 },
      view: "query",
      focusedIndex: 3,
      orderedIds: ["a", "b"],
    });
    expect(focus.index).toBeLessThan(2);
    expect(focus.key).toBeDefined();
  });
  it("does not restore a prior query's cursor after changing views", () => {
    const previous = { view: "old", key: "cached", index: 0 };
    const refreshing = getSearchFocus({
      previous,
      view: "new",
      focusedIndex: 0,
      orderedIds: [],
    });
    expect(
      getSearchFocus({
        previous: refreshing,
        view: "new",
        focusedIndex: 0,
        orderedIds: ["new", "cached"],
      }).index,
    ).toBe(0);
  });
  it("honors explicit cursor movement instead of restoring a previous row", () => {
    expect(
      getSearchFocus({
        previous: { view: "query", key: "cached", index: 0 },
        view: "query",
        focusedIndex: 1,
        orderedIds: ["cached", "new"],
      }).key,
    ).toBe("new");
  });
});

function createDatedThread(internalDate: string) {
  return { messages: [{ internalDate }] };
}

function createBox({
  top,
  bottom,
  scrollTop = 0,
}: {
  top: number;
  bottom: number;
  scrollTop?: number;
}): HTMLElement {
  return {
    scrollTop,
    getBoundingClientRect: () => ({
      top,
      bottom,
      left: 0,
      right: 0,
      width: 0,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON() {},
    }),
  } as HTMLElement;
}

function target(key: string, emailAccountId: string, threadId = key) {
  return {
    key,
    selection: { emailAccountId, threadId },
    thread: { key },
  };
}

describe("getComposeTargetMessageId", () => {
  it("targets the latest delivered message when saved drafts follow it", () => {
    expect(
      getComposeTargetMessageId([
        { id: "incoming", labelIds: ["INBOX"] },
        { id: "sent", labelIds: ["SENT"] },
        { id: "saved-reply", labelIds: ["DRAFT"] },
        { id: "saved-forward", labelIds: ["DRAFT"] },
      ]),
    ).toBe("sent");
  });

  it("keeps a draft-only conversation editable", () => {
    expect(
      getComposeTargetMessageId([{ id: "draft", labelIds: ["DRAFT"] }]),
    ).toBe("draft");
  });

  it("waits for a message when the thread has not loaded", () => {
    expect(getComposeTargetMessageId([])).toBeUndefined();
  });
});

describe("getPreviousThreadAfterRemoval", () => {
  it("has nothing above the first conversation, so the removal's choice stays", () => {
    expect(
      getPreviousThreadAfterRemoval({
        threadIds: ["a", "b", "c"],
        currentThreadIndex: 0,
        removedThreadIds: ["a"],
      }),
    ).toBeNull();
  });

  it("skips removed conversations and indexes the shortened list", () => {
    expect(
      getPreviousThreadAfterRemoval({
        threadIds: ["a", "b", "c", "d"],
        currentThreadIndex: 3,
        removedThreadIds: ["b", "c", "d"],
      }),
    ).toEqual({ id: "a", index: 0 });
    expect(
      getPreviousThreadAfterRemoval({
        threadIds: ["a", "b", "c", "d"],
        currentThreadIndex: 3,
        removedThreadIds: ["a", "d"],
      }),
    ).toEqual({ id: "c", index: 1 });
  });

  it("starts from the open conversation's row when it is listed", () => {
    expect(
      getPreviousThreadAfterRemoval({
        threadIds: ["a", "b", "c", "d"],
        currentThreadId: "c",
        currentThreadIndex: 0,
        removedThreadIds: ["c"],
      }),
    ).toEqual({ id: "b", index: 1 });
  });

  it("falls back to the last focused row when the open conversation has left the list", () => {
    expect(
      getPreviousThreadAfterRemoval({
        threadIds: ["a", "b", "d"],
        currentThreadId: "c",
        currentThreadIndex: 2,
        removedThreadIds: ["c"],
      }),
    ).toEqual({ id: "b", index: 1 });
    expect(
      getPreviousThreadAfterRemoval({
        threadIds: ["a", "b"],
        currentThreadId: "c",
        currentThreadIndex: 2,
        removedThreadIds: ["c"],
      }),
    ).toEqual({ id: "b", index: 1 });
  });
});

describe("getRemovedOpenThreadKey", () => {
  it("names the open conversation when the action removes it", () => {
    expect(
      getRemovedOpenThreadKey({
        openThreadKey: "b",
        removedThreadIds: ["a", "b"],
      }),
    ).toBe("b");
  });

  it("ignores an open conversation the selection leaves alone", () => {
    expect(
      getRemovedOpenThreadKey({
        openThreadKey: "c",
        removedThreadIds: ["a", "b"],
      }),
    ).toBeNull();
    expect(
      getRemovedOpenThreadKey({ openThreadKey: null, removedThreadIds: ["a"] }),
    ).toBeNull();
  });
});

describe("didUserMoveOnDuringAction", () => {
  it("counts a row cursor move while no reader is open", () => {
    expect(
      didUserMoveOnDuringAction({
        openThreadKeyBefore: null,
        openThreadKeyAfter: null,
        focusMovesBefore: 3,
        focusMovesAfter: 4,
        listViewBefore: "inbox",
        listViewAfter: "inbox",
      }),
    ).toBe(true);
  });

  it("stays put when nothing changed while no reader is open", () => {
    expect(
      didUserMoveOnDuringAction({
        openThreadKeyBefore: null,
        openThreadKeyAfter: null,
        focusMovesBefore: 3,
        focusMovesAfter: 3,
        listViewBefore: "inbox",
        listViewAfter: "inbox",
      }),
    ).toBe(false);
  });

  it("counts opening, closing or switching the reader", () => {
    for (const [before, after] of [
      [null, "a"],
      ["a", null],
      ["a", "b"],
    ] as const) {
      expect(
        didUserMoveOnDuringAction({
          openThreadKeyBefore: before,
          openThreadKeyAfter: after,
          focusMovesBefore: 0,
          focusMovesAfter: 0,
          listViewBefore: "inbox",
          listViewAfter: "inbox",
        }),
      ).toBe(true);
    }
  });

  it("counts going to another mailbox while no reader is open", () => {
    expect(
      didUserMoveOnDuringAction({
        openThreadKeyBefore: null,
        openThreadKeyAfter: null,
        focusMovesBefore: 0,
        focusMovesAfter: 0,
        listViewBefore: '{"labelId":"L"}',
        listViewAfter: '{"type":"inbox"}',
      }),
    ).toBe(true);
  });

  it("ignores a cursor move that leaves the open reader in place", () => {
    expect(
      didUserMoveOnDuringAction({
        openThreadKeyBefore: "a",
        openThreadKeyAfter: "a",
        focusMovesBefore: 0,
        focusMovesAfter: 2,
        listViewBefore: "inbox",
        listViewAfter: "inbox",
      }),
    ).toBe(false);
  });

  it("keeps a closed list's J/K move when combined with the previous-row step", () => {
    const userMovedOn = didUserMoveOnDuringAction({
      openThreadKeyBefore: null,
      openThreadKeyAfter: null,
      focusMovesBefore: 0,
      focusMovesAfter: 1,
      listViewBefore: "inbox",
      listViewAfter: "inbox",
    });
    expect(
      shouldMoveToPreviousAfterRemoval({
        queuedThreadKeys: ["b"],
        removedOpenThreadKey: null,
        userMovedOn,
      }),
    ).toBe(false);
  });
});

describe("shouldMoveToPreviousAfterRemoval", () => {
  it("moves on once the removal went through and the user stayed put", () => {
    expect(
      shouldMoveToPreviousAfterRemoval({
        queuedThreadKeys: ["b"],
        removedOpenThreadKey: "b",
        userMovedOn: false,
      }),
    ).toBe(true);
    expect(
      shouldMoveToPreviousAfterRemoval({
        queuedThreadKeys: ["b"],
        removedOpenThreadKey: null,
        userMovedOn: false,
      }),
    ).toBe(true);
  });

  it("keeps a closed list's focus when the removal is rejected", () => {
    expect(
      shouldMoveToPreviousAfterRemoval({
        queuedThreadKeys: [],
        removedOpenThreadKey: null,
        userMovedOn: false,
      }),
    ).toBe(false);
  });

  it("stays with an open conversation whose removal failed", () => {
    expect(
      shouldMoveToPreviousAfterRemoval({
        queuedThreadKeys: ["a"],
        removedOpenThreadKey: "b",
        userMovedOn: false,
      }),
    ).toBe(false);
  });

  it("leaves a conversation the user opened while the removal was pending", () => {
    expect(
      shouldMoveToPreviousAfterRemoval({
        queuedThreadKeys: ["b"],
        removedOpenThreadKey: "b",
        userMovedOn: true,
      }),
    ).toBe(false);
  });
});
