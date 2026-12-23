import { afterEach, describe, expect, it, vi } from "vitest";
import { redirectToSafeUrl } from "@/utils/redirect";
import { swrFetcher } from "./swr-fetcher";

vi.mock("@/utils/redirect", () => ({ redirectToSafeUrl: vi.fn() }));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("swrFetcher", () => {
  it.each([
    "NO_REFRESH_TOKEN",
    "MICROSOFT_AUTH_EXPIRED",
  ])("returns %s to background callers without navigating", async (errorCode) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ errorCode, isKnownError: true }, { status: 401 }),
      ),
    );
    await expect(
      swrFetcher("/api/threads/a", undefined, "account", {
        redirectOnAuthError: false,
      }),
    ).rejects.toMatchObject({ info: { errorCode } });
    expect(redirectToSafeUrl).not.toHaveBeenCalled();
    await swrFetcher("/api/threads/a", undefined, "account");
    expect(redirectToSafeUrl).toHaveBeenCalledWith(
      "/account/permissions/consent",
    );
  });

  it("replaces the browser's opaque network error with a readable one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
    );

    await expect(swrFetcher("/api/user/email-account")).rejects.toThrow(
      "Couldn't connect to Inbox Zero. Check your internet connection and try again.",
    );
  });

  it("lets aborted requests through unchanged", async () => {
    const abort = new DOMException("The operation was aborted.", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abort));

    await expect(swrFetcher("/api/user/email-account")).rejects.toBe(abort);
  });
});
