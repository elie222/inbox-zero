import { afterEach, describe, expect, it } from "vitest";
import {
  COMPOSER_REQUEST_TTL_MS,
  clearComposerRequests,
  hasComposerRequest,
  requestComposer,
  takeComposerRequest,
} from "./composer-requests";

afterEach(clearComposerRequests);

describe("composer requests", () => {
  it("hands a request to the thread's composer once", () => {
    requestComposer("thread-1", { text: "Sounds good." }, 1000);

    expect(hasComposerRequest("thread-1")).toBe(true);
    expect(hasComposerRequest("thread-2")).toBe(false);
    expect(takeComposerRequest("thread-1", 1500)).toEqual({
      text: "Sounds good.",
    });
    expect(takeComposerRequest("thread-1", 1600)).toBeNull();
  });

  it("drops a request no composer took in time", () => {
    requestComposer("thread-1", { writeWithAi: true }, 0);
    expect(
      takeComposerRequest("thread-1", COMPOSER_REQUEST_TTL_MS + 1),
    ).toBeNull();
    expect(hasComposerRequest("thread-1")).toBe(false);
  });

  it("keeps only the latest request for a thread", () => {
    requestComposer("thread-1", { text: "One" }, 0);
    requestComposer("thread-1", { writeWithAi: true }, 1);
    expect(takeComposerRequest("thread-1", 2)).toEqual({ writeWithAi: true });
  });
});
