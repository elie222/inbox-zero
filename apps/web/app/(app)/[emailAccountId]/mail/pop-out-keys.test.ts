import { describe, expect, it } from "vitest";
import {
  resolvePopOutTarget,
  resolveShiftR,
} from "@/app/(app)/[emailAccountId]/mail/pop-out-keys";

const listView = {
  hasOpenThread: false,
  layout: "list" as const,
  targetInList: false,
  isMailOverlayOpen: false,
  canFilterList: true,
  canFilterNoReply: true,
};

describe("resolveShiftR", () => {
  it("toggles No Reply in the conversation list", () => {
    expect(resolveShiftR(listView)).toBe("toggleFilter");
  });

  it("pops out a reply with a conversation open", () => {
    expect(resolveShiftR({ ...listView, hasOpenThread: true })).toBe("popOut");
  });

  it("toggles No Reply from the split layout's list, which always shows a conversation", () => {
    expect(
      resolveShiftR({
        ...listView,
        hasOpenThread: true,
        layout: "split",
        targetInList: true,
      }),
    ).toBe("toggleFilter");
  });

  it("pops out a reply from the split layout's reader", () => {
    expect(
      resolveShiftR({
        ...listView,
        hasOpenThread: true,
        layout: "split",
        targetInList: false,
      }),
    ).toBe("popOut");
  });

  it("does nothing in the list when the engine cannot filter No Reply", () => {
    expect(resolveShiftR({ ...listView, canFilterNoReply: false })).toBeNull();
    expect(
      resolveShiftR({
        ...listView,
        hasOpenThread: true,
        layout: "split",
        targetInList: true,
        canFilterNoReply: false,
      }),
    ).toBeNull();
  });

  it("does nothing where list filters are off (search, Scheduled, Reminders)", () => {
    expect(resolveShiftR({ ...listView, canFilterList: false })).toBeNull();
  });

  it("does nothing while a dialog is in front", () => {
    expect(resolveShiftR({ ...listView, isMailOverlayOpen: true })).toBeNull();
    expect(
      resolveShiftR({
        ...listView,
        hasOpenThread: true,
        isMailOverlayOpen: true,
      }),
    ).toBeNull();
  });
});

describe("resolvePopOutTarget", () => {
  const base = {
    composeTargetMessageId: "m-1",
    isMailOverlayOpen: false,
    poppedOutDraftSessionId: undefined,
  };

  it("files replies and reply alls as reply composers, forwards as forward", () => {
    expect(resolvePopOutTarget({ ...base, mode: "reply" })).toEqual({
      messageId: "m-1",
      draftMode: "reply",
    });
    expect(resolvePopOutTarget({ ...base, mode: "replyAll" })).toEqual({
      messageId: "m-1",
      draftMode: "reply",
    });
    expect(resolvePopOutTarget({ ...base, mode: "forward" })).toEqual({
      messageId: "m-1",
      draftMode: "forward",
    });
  });

  it("files nothing without a message to answer", () => {
    expect(
      resolvePopOutTarget({
        ...base,
        mode: "reply",
        composeTargetMessageId: undefined,
      }),
    ).toBeNull();
  });

  it("files nothing while a dialog is in front", () => {
    expect(
      resolvePopOutTarget({ ...base, mode: "reply", isMailOverlayOpen: true }),
    ).toBeNull();
  });

  // No inline composer would claim it, and the reply coming back inline later
  // would pop straight out again.
  it("files nothing when that composer is already in its own window", () => {
    expect(
      resolvePopOutTarget({
        ...base,
        mode: "replyAll",
        poppedOutDraftSessionId: "m-1:reply",
      }),
    ).toBeNull();
    expect(
      resolvePopOutTarget({
        ...base,
        mode: "forward",
        poppedOutDraftSessionId: "m-1:forward",
      }),
    ).toBeNull();
  });

  it("still pops out when a different composer is in the window", () => {
    expect(
      resolvePopOutTarget({
        ...base,
        mode: "forward",
        poppedOutDraftSessionId: "m-1:reply",
      }),
    ).toEqual({ messageId: "m-1", draftMode: "forward" });
    expect(
      resolvePopOutTarget({
        ...base,
        mode: "reply",
        poppedOutDraftSessionId: "m-2:reply",
      }),
    ).toEqual({ messageId: "m-1", draftMode: "reply" });
  });
});
