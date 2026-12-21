import { describe, expect, it } from "vitest";
import { resolvePendingComposeRequest } from "./pending-compose-request";

describe("resolvePendingComposeRequest", () => {
  it("keeps a Reply all from the list until the conversation has loaded", () => {
    const request = { mode: "reply" as const, threadKey: "t1", replyAll: true };

    expect(
      resolvePendingComposeRequest(request, {
        openThreadKey: "t1",
        settled: false,
        messageId: undefined,
      }),
    ).toEqual({ kind: "wait" });
    expect(
      resolvePendingComposeRequest(request, {
        openThreadKey: "t1",
        settled: true,
        messageId: "m2",
      }),
    ).toEqual({ kind: "reply", messageId: "m2", replyAll: true });
  });

  it("replies to the sender only when R asked", () => {
    expect(
      resolvePendingComposeRequest(
        { mode: "reply", threadKey: "t1" },
        { openThreadKey: "t1", settled: true, messageId: "m2" },
      ),
    ).toEqual({ kind: "reply", messageId: "m2", replyAll: false });
  });

  it("forwards the latest message once the conversation has loaded", () => {
    const request = { mode: "forward" as const, threadKey: "t1" };

    expect(
      resolvePendingComposeRequest(request, {
        openThreadKey: "t1",
        settled: true,
        messageId: undefined,
      }),
    ).toEqual({ kind: "wait" });
    expect(
      resolvePendingComposeRequest(request, {
        openThreadKey: "t1",
        settled: true,
        messageId: "m3",
      }),
    ).toEqual({ kind: "forward", messageId: "m3" });
  });

  it("drops the request once the reader shows another conversation", () => {
    expect(
      resolvePendingComposeRequest(
        { mode: "forward", threadKey: "t1" },
        { openThreadKey: "t2", settled: true, messageId: "m9" },
      ),
    ).toEqual({ kind: "drop" });
  });
});
