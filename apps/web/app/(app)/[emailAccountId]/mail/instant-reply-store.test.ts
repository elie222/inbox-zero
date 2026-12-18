import { afterEach, describe, expect, it } from "vitest";
import {
  clearInstantReplies,
  cycleInstantReply,
  getHighlightedInstantReply,
  getInstantReplies,
  publishInstantReplies,
  setInstantReplyHighlight,
} from "./instant-reply-store";

afterEach(() => clearInstantReplies("thread-1"));

describe("instant reply store", () => {
  it("highlights nothing until Tab, then cycles both ways and wraps", () => {
    publishInstantReplies("thread-1", "m1", ["Yes", "No", "Later"]);
    expect(getHighlightedInstantReply("thread-1")).toBeNull();

    cycleInstantReply("thread-1", 1);
    expect(getHighlightedInstantReply("thread-1")).toBe("Yes");
    cycleInstantReply("thread-1", 1);
    cycleInstantReply("thread-1", 1);
    expect(getHighlightedInstantReply("thread-1")).toBe("Later");
    cycleInstantReply("thread-1", 1);
    expect(getHighlightedInstantReply("thread-1")).toBe("Yes");
    cycleInstantReply("thread-1", -1);
    expect(getHighlightedInstantReply("thread-1")).toBe("Later");
  });

  it("starts from the last suggestion with Shift+Tab", () => {
    publishInstantReplies("thread-1", "m1", ["Yes", "No", "Later"]);
    cycleInstantReply("thread-1", -1);
    expect(getHighlightedInstantReply("thread-1")).toBe("Later");
  });

  it("keeps the highlight when the same suggestions are published again", () => {
    publishInstantReplies("thread-1", "m1", ["Yes", "No"]);
    cycleInstantReply("thread-1", 1);
    publishInstantReplies("thread-1", "m1", ["Yes", "No"]);
    expect(getHighlightedInstantReply("thread-1")).toBe("Yes");

    publishInstantReplies("thread-1", "m2", ["Sure"]);
    expect(getHighlightedInstantReply("thread-1")).toBeNull();
  });

  it("clears the highlight and the suggestions", () => {
    publishInstantReplies("thread-1", "m1", ["Yes"]);
    cycleInstantReply("thread-1", 1);
    setInstantReplyHighlight("thread-1", null);
    expect(getHighlightedInstantReply("thread-1")).toBeNull();

    clearInstantReplies("thread-1");
    expect(getInstantReplies("thread-1")).toBeNull();
    expect(cycleInstantReply("thread-1", 1)).toBeNull();
  });

  it("treats an empty list as no suggestions", () => {
    publishInstantReplies("thread-1", "m1", []);
    expect(getInstantReplies("thread-1")).toBeNull();
  });
});
