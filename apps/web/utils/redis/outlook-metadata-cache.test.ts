import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  getCachedOutlookCategoryMap,
  getCachedOutlookFolderIds,
  invalidateCachedOutlookCategoryMap,
  setCachedOutlookCategoryMap,
  setCachedOutlookFolderIds,
} from "./outlook-metadata-cache";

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

describe("outlook metadata cache", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("caches complete well-known folder IDs with a 24h TTL and rejects partial snapshots", async () => {
    await setCachedOutlookFolderIds("acct-1", { inbox: "inbox-id" });
    expect(redis.set).not.toHaveBeenCalled();

    const full = {
      inbox: "inbox-id",
      archive: "archive-id",
      sentitems: "sent-id",
    };
    await setCachedOutlookFolderIds("acct-1", full);
    expect(redis.set).toHaveBeenCalledWith("outlook:folder-ids:acct-1", full, {
      ex: 24 * 60 * 60,
    });

    vi.mocked(redis.get).mockResolvedValueOnce(full);
    expect(await getCachedOutlookFolderIds("acct-1")).toEqual(full);

    vi.mocked(redis.get).mockResolvedValueOnce({ inbox: "inbox-id" });
    expect(await getCachedOutlookFolderIds("acct-1")).toBeNull();
  });

  it("caches, reads, and invalidates Outlook category maps", async () => {
    const map = new Map([
      ["Work", "cat-1"],
      ["Personal", "cat-2"],
    ]);

    await setCachedOutlookCategoryMap("acct-1", map);
    expect(redis.set).toHaveBeenCalledWith(
      "outlook:category-map:acct-1",
      { Work: "cat-1", Personal: "cat-2" },
      { ex: 300 },
    );

    vi.mocked(redis.get).mockResolvedValueOnce({
      Work: "cat-1",
      Personal: "cat-2",
    });
    expect(await getCachedOutlookCategoryMap("acct-1")).toEqual(map);

    await invalidateCachedOutlookCategoryMap("acct-1");
    expect(redis.del).toHaveBeenCalledWith("outlook:category-map:acct-1");
  });

  it("fails open on redis errors", async () => {
    vi.mocked(redis.get).mockRejectedValueOnce(new Error("redis down"));
    expect(await getCachedOutlookFolderIds("acct-1")).toBeNull();

    vi.mocked(redis.get).mockRejectedValueOnce(new Error("redis down"));
    expect(await getCachedOutlookCategoryMap("acct-1")).toBeNull();
  });
});
