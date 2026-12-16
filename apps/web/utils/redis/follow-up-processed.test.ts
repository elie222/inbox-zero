import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  cacheProcessedFollowUpHistoryIds,
  getCachedProcessedFollowUpHistoryIds,
} from "./follow-up-processed";

vi.mock("@/env", () => ({
  env: {
    REDIS_HTTP_URL: "https://redis.test",
    REDIS_HTTP_TOKEN: "test-token",
  },
}));

vi.mock("@/utils/redis", () => ({
  redis: {
    hmget: vi.fn(),
    hset: vi.fn(),
    expire: vi.fn(),
  },
}));

describe("follow-up processed history cache", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads cached historyIds for candidate threadIds", async () => {
    vi.mocked(redis.hmget).mockResolvedValue({
      t1: "h:1001",
      t2: null,
      t3: "h:1003",
    });

    const result = await getCachedProcessedFollowUpHistoryIds({
      emailAccountId: "acct-1",
      systemType: "TO_REPLY",
      threadIds: ["t1", "t2", "t3"],
    });

    expect(redis.hmget).toHaveBeenCalledWith(
      "follow-up:processed-history:acct-1:TO_REPLY",
      "t1",
      "t2",
      "t3",
    );
    expect(result).toEqual(
      new Map([
        ["t1", "1001"],
        ["t3", "1003"],
      ]),
    );
  });

  it("fails open when redis read throws", async () => {
    vi.mocked(redis.hmget).mockRejectedValue(new Error("redis down"));

    const result = await getCachedProcessedFollowUpHistoryIds({
      emailAccountId: "acct-1",
      systemType: "TO_REPLY",
      threadIds: ["t1"],
    });

    expect(result.size).toBe(0);
  });

  it("caches threadId -> historyId entries with a 7-day TTL", async () => {
    await cacheProcessedFollowUpHistoryIds({
      emailAccountId: "acct-1",
      systemType: "AWAITING_REPLY",
      entries: [
        { threadId: "t1", historyId: "2001" },
        { threadId: "t2", historyId: "2002" },
      ],
    });

    expect(redis.hset).toHaveBeenCalledWith(
      "follow-up:processed-history:acct-1:AWAITING_REPLY",
      { t1: "h:2001", t2: "h:2002" },
    );
    expect(redis.expire).toHaveBeenCalledWith(
      "follow-up:processed-history:acct-1:AWAITING_REPLY",
      7 * 24 * 60 * 60,
    );
  });
});
