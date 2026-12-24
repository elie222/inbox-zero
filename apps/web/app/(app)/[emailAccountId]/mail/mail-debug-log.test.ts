// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearMailStateTransitions,
  getMailStateTransitions,
  MAX_MAIL_DEBUG_EVENTS,
  recordMailStateTransition,
} from "./mail-debug-log";

describe("mail-debug-log", () => {
  beforeEach(() => {
    clearMailStateTransitions();
  });

  it("records events in order and exposes them via window.__inboxZeroMailDebug", () => {
    recordMailStateTransition("optimistic_archive:hide", { count: 2 });
    recordMailStateTransition("reader:advance_past", { fromKey: "t-1" });

    const events = getMailStateTransitions();
    expect(events).toHaveLength(2);
    expect(events[0]?.type).toBe("optimistic_archive:hide");
    expect(events[0]?.details).toEqual({ count: 2 });
    expect(events[1]?.type).toBe("reader:advance_past");
    expect(events[1]?.seq).toBeGreaterThan(events[0]?.seq ?? 0);
    expect(window.__inboxZeroMailDebug?.getEvents()).toEqual(events);
  });

  it("evicts oldest entries once the ring buffer reaches capacity", () => {
    const total = MAX_MAIL_DEBUG_EVENTS + 25;
    for (let i = 0; i < total; i++) {
      recordMailStateTransition("reader:open_thread", { index: i });
    }

    const events = getMailStateTransitions();
    expect(events).toHaveLength(MAX_MAIL_DEBUG_EVENTS);
    expect(events[0]?.details).toEqual({ index: 25 });
    expect(events.at(-1)?.details).toEqual({ index: total - 1 });
  });

  it("clears buffered events", () => {
    recordMailStateTransition("reader:rollback", { restoredKey: "t-2" });
    expect(getMailStateTransitions()).toHaveLength(1);

    clearMailStateTransitions();
    expect(getMailStateTransitions()).toEqual([]);
  });

  it("skips recording and global attachment in production without desktop or opt-in", () => {
    const previousEnv = process.env.NODE_ENV;
    window.__inboxZeroMailDebug = undefined;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV =
        "production";
      recordMailStateTransition("reader:open_thread", { nextKey: "t-9" });
      expect(getMailStateTransitions()).toEqual([]);
      expect(window.__inboxZeroMailDebug).toBeUndefined();
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV =
        previousEnv;
    }
  });
});
