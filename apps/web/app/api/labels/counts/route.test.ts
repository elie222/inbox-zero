import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockGetLabels,
  mockGetLabelById,
  mockGetLabelsByIds,
  mockGetInboxStats,
  mockGetFolderCounts,
  mockRedisGet,
  mockRedisSet,
  providerName,
} = vi.hoisted(() => ({
  mockGetLabels: vi.fn(),
  mockGetLabelById: vi.fn(),
  mockGetLabelsByIds: {
    current: undefined as undefined | ReturnType<typeof vi.fn>,
  },
  mockGetInboxStats: vi.fn(),
  mockGetFolderCounts: vi.fn(),
  mockRedisGet: vi.fn(),
  mockRedisSet: vi.fn(),
  providerName: { current: "google" as "google" | "microsoft" },
}));

vi.mock("@/utils/redis", () => ({
  redis: {
    get: (...args: unknown[]) => mockRedisGet(...args),
    set: (...args: unknown[]) => mockRedisSet(...args),
  },
}));

vi.mock("@/utils/middleware", async () => {
  const { createScopedLogger } =
    await vi.importActual<typeof import("@/utils/logger")>("@/utils/logger");
  const logger = createScopedLogger("test/labels-counts");

  return {
    withEmailProvider:
      (
        _name: string,
        handler: (
          request: NextRequest & Record<string, unknown>,
        ) => Promise<Response>,
      ) =>
      (request: NextRequest) =>
        handler(
          Object.assign(request, {
            auth: { emailAccountId: "email-account-id" },
            logger,
            emailProvider: {
              get name() {
                return providerName.current;
              },
              getLabels: mockGetLabels,
              getLabelById: mockGetLabelById,
              get getLabelsByIds() {
                return mockGetLabelsByIds.current;
              },
              getInboxStats: mockGetInboxStats,
              getFolderCounts: mockGetFolderCounts,
            },
          }),
        ),
  };
});

import { GET } from "./route";

const request = () =>
  new NextRequest("http://localhost:3000/api/labels/counts");

function counts(body: { counts: Array<{ id: string }> }) {
  return body.counts.map((count) => count.id);
}

describe("GET /api/labels/counts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    providerName.current = "google";
    mockGetLabelsByIds.current = undefined;
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
    mockGetLabels.mockResolvedValue([{ id: "Label_1", name: "Work" }]);
    mockGetLabelById.mockImplementation(async (id: string) => ({
      id,
      name: id,
      threadsTotal: 10,
      threadsUnread: 3,
    }));
  });

  it("returns unread and total counts per label and category", async () => {
    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(counts(body)).toEqual([
      "INBOX",
      "DRAFT",
      "SENT",
      "CATEGORY_PERSONAL",
      "CATEGORY_SOCIAL",
      "CATEGORY_PROMOTIONS",
      "CATEGORY_UPDATES",
      "CATEGORY_FORUMS",
      "Label_1",
    ]);
    expect(body.counts[0]).toEqual({
      id: "INBOX",
      name: "Inbox",
      kind: "system",
      total: 10,
      unread: 3,
    });
    expect(body.counts.at(-1)).toMatchObject({
      id: "Label_1",
      name: "Work",
      kind: "label",
    });
    expect(body.partial).toBe(false);
  });

  it("caches label counts but refreshes the inbox count on later requests", async () => {
    const first = await GET(request());
    const firstBody = await first.json();

    expect(mockRedisSet).toHaveBeenCalledWith(
      "label-counts:email-account-id",
      firstBody,
      { ex: 60 },
    );

    mockGetLabelById.mockClear();
    mockGetLabels.mockClear();
    mockRedisGet.mockResolvedValue(firstBody);
    mockGetLabelById.mockResolvedValue({
      id: "INBOX",
      name: "Inbox",
      threadsTotal: 8,
      threadsUnread: 1,
    });

    const second = await GET(request());
    const secondBody = await second.json();

    expect(secondBody.counts[0]).toEqual({
      id: "INBOX",
      name: "Inbox",
      kind: "system",
      total: 8,
      unread: 1,
    });
    expect(mockGetLabels).not.toHaveBeenCalled();
    expect(mockGetLabelById).toHaveBeenCalledOnce();
    expect(mockGetLabelById).toHaveBeenCalledWith("INBOX");
  });

  it("keeps the other counts when a single label lookup fails", async () => {
    mockGetLabelById.mockImplementation(async (id: string) => {
      if (id === "CATEGORY_SOCIAL") throw new Error("Gmail is unhappy");
      return { id, name: id, threadsTotal: 4, threadsUnread: 1 };
    });

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(counts(body)).not.toContain("CATEGORY_SOCIAL");
    expect(counts(body)).toContain("INBOX");
    expect(body.partial).toBe(true);
  });

  it("degrades to an empty result when the provider fails", async () => {
    mockGetLabels.mockRejectedValue(new Error("Gmail is down"));

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ counts: [], partial: true });
    expect(mockRedisSet).not.toHaveBeenCalled();
  });

  it("still returns counts when the cache is unavailable", async () => {
    mockRedisGet.mockRejectedValue(new Error("redis down"));
    mockRedisSet.mockRejectedValue(new Error("redis down"));

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(counts(body)).toContain("INBOX");
  });

  it("returns system and custom folder counts for Outlook", async () => {
    providerName.current = "microsoft";
    mockGetFolderCounts.mockResolvedValue([
      {
        id: "outlook-inbox-id",
        name: "Inbox",
        systemType: "INBOX",
        total: 7,
        unread: 2,
      },
      {
        id: "folder-projects",
        name: "Projects",
        total: 4,
        unread: 1,
      },
    ]);

    const response = await GET(request());
    const body = await response.json();

    expect(body).toEqual({
      counts: [
        { id: "INBOX", name: "Inbox", kind: "system", total: 7, unread: 2 },
        {
          id: "folder-projects",
          name: "Projects",
          kind: "folder",
          total: 4,
          unread: 1,
        },
      ],
      partial: false,
    });
    expect(mockGetLabelById).not.toHaveBeenCalled();
    expect(mockGetInboxStats).not.toHaveBeenCalled();
  });

  it("batches Gmail label lookups via getLabelsByIds when available", async () => {
    const batchFn = vi.fn().mockImplementation(async (ids: string[]) => {
      const map = new Map();
      for (const id of ids) {
        if (id === "CATEGORY_SOCIAL") continue;
        map.set(id, { id, name: id, threadsTotal: 12, threadsUnread: 2 });
      }
      return map;
    });
    mockGetLabelsByIds.current = batchFn;

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(batchFn).toHaveBeenCalledOnce();
    expect(batchFn).toHaveBeenCalledWith([
      "INBOX",
      "DRAFT",
      "SENT",
      "CATEGORY_PERSONAL",
      "CATEGORY_SOCIAL",
      "CATEGORY_PROMOTIONS",
      "CATEGORY_UPDATES",
      "CATEGORY_FORUMS",
      "Label_1",
    ]);
    expect(mockGetLabelById).not.toHaveBeenCalled();
    expect(counts(body)).toContain("INBOX");
    expect(counts(body)).toContain("Label_1");
    expect(counts(body)).not.toContain("CATEGORY_SOCIAL");
    expect(body.partial).toBe(true);
    expect(mockRedisSet).not.toHaveBeenCalled();
  });

  it("falls back to per-label lookups when getLabelsByIds throws", async () => {
    mockGetLabelsByIds.current = vi
      .fn()
      .mockRejectedValue(new Error("batch retry limit exceeded"));

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mockGetLabelById).toHaveBeenCalled();
    expect(counts(body)).toContain("INBOX");
    expect(body.partial).toBe(false);
  });

  it("does not fall back to per-label lookups when getLabelsByIds is rate limited", async () => {
    mockGetLabelsByIds.current = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("Rate limit exceeded"), { status: 429 }),
      );

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ counts: [], partial: true });
    expect(mockGetLabelById).not.toHaveBeenCalled();
    expect(mockRedisSet).not.toHaveBeenCalled();
  });
});
