import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  getCachedGmailLabels,
  getCachedGmailSendAs,
  invalidateCachedGmailLabels,
  setCachedGmailLabels,
  setCachedGmailSendAs,
} from "./gmail-metadata-cache";

vi.mock("@/env", () => ({
  env: {
    REDIS_HTTP_URL: "https://redis.test",
    REDIS_HTTP_TOKEN: "test-token",
  },
}));

vi.mock("@/utils/redis", () => ({
  redis: {
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
  },
}));

describe("gmail metadata cache", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("caches minimal label metadata and invalidates on mutation", async () => {
    await setCachedGmailLabels("acct-1", [
      {
        id: "Label_1",
        name: "Work",
        type: "user",
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
        threadsTotal: 42,
      },
    ]);

    expect(redis.set).toHaveBeenCalledWith(
      "gmail:labels:acct-1",
      [
        {
          id: "Label_1",
          name: "Work",
          type: "user",
          color: undefined,
          labelListVisibility: "labelShow",
          messageListVisibility: "show",
        },
      ],
      { ex: 300 },
    );

    await invalidateCachedGmailLabels("acct-1");
    expect(redis.del).toHaveBeenCalledWith("gmail:labels:acct-1");
  });

  it("reads cached labels and sendAs and fails open on errors", async () => {
    vi.mocked(redis.get).mockResolvedValueOnce([{ id: "Label_1", name: "A" }]);
    expect(await getCachedGmailLabels("acct-1")).toEqual([
      { id: "Label_1", name: "A" },
    ]);

    vi.mocked(redis.get).mockRejectedValueOnce(new Error("redis down"));
    expect(await getCachedGmailSendAs("acct-1")).toBeNull();
  });

  it("caches sendAs signatures with a 15-minute TTL", async () => {
    const signatures = [
      {
        email: "user@example.com",
        signature: "Best",
        isDefault: true,
        isPrimary: true,
        isVerified: true,
      },
    ];

    await setCachedGmailSendAs("acct-1", signatures);
    expect(redis.set).toHaveBeenCalledWith("gmail:send-as:acct-1", signatures, {
      ex: 900,
    });
  });
});
