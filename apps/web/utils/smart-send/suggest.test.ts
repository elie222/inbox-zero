import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { createScopedLogger } from "@/utils/logger";
import { redis } from "@/utils/redis";
import {
  getSmartSendCacheKey,
  getSmartSendContacts,
  getSmartSendSuggestion,
  readContactReplyTimes,
} from "./suggest";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/redis", () => ({
  redis: { get: vi.fn(), set: vi.fn() },
}));

const logger = createScopedLogger("smart-send-test");
const now = new Date("2026-12-16T06:00:00Z");

function fromMessage(from: string, iso: string, inReplyTo?: string) {
  return {
    from,
    timestamp: new Date(iso).getTime(),
    isReply: Boolean(inReplyTo),
  };
}

describe("getSmartSendContacts", () => {
  it("splits headers, lowercases, drops the user and duplicates", () => {
    expect(
      getSmartSendContacts(
        ["Ann <Ann@Example.com>, me@company.example", "ann@example.com"],
        "Me <me@company.example>",
      ),
    ).toEqual(["ann@example.com"]);
  });

  it("reads at most five recipients, in the order given", () => {
    const many = Array.from({ length: 15 }, (_, i) => `p${i}@example.com`);
    expect(getSmartSendContacts(many, "me@example.com")).toEqual([
      "p0@example.com",
      "p1@example.com",
      "p2@example.com",
      "p3@example.com",
      "p4@example.com",
    ]);
  });
});

describe("readContactReplyTimes", () => {
  it("prefers replies when there are enough of them", async () => {
    const replies = Array.from({ length: 5 }, (_, i) =>
      fromMessage("ann@example.com", `2026-12-0${i + 1}T10:00:00Z`, "<x>"),
    );
    const provider = {
      getMessageTimesFromSender: vi
        .fn()
        .mockResolvedValue([
          ...replies,
          fromMessage("Ann <ann@example.com>", "2026-12-07T20:00:00Z"),
          fromMessage("other@example.com", "2026-12-07T10:00:00Z", "<y>"),
        ]),
    };
    const times = await readContactReplyTimes({
      provider,
      contact: "ann@example.com",
      now,
    });
    expect(times).toHaveLength(5);
    expect(provider.getMessageTimesFromSender).toHaveBeenCalledWith(
      expect.objectContaining({
        senderEmail: "ann@example.com",
        maxResults: 20,
      }),
    );
  });

  it("uses every message from them when replies are few", async () => {
    const provider = {
      getMessageTimesFromSender: vi
        .fn()
        .mockResolvedValue([
          fromMessage("ann@example.com", "2026-12-01T10:00:00Z", "<x>"),
          fromMessage("ann@example.com", "2026-12-02T10:00:00Z"),
        ]),
    };
    expect(
      await readContactReplyTimes({
        provider,
        contact: "ann@example.com",
        now,
      }),
    ).toHaveLength(2);
  });
});

describe("getSmartSendSuggestion", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "me@company.example",
      timezone: "Europe/Berlin",
      account: { provider: "google" },
    } as never);
  });

  it("reads uncached contacts once and caches them without the address in the key", async () => {
    vi.mocked(redis.get).mockResolvedValue(null);
    const provider = {
      getMessageTimesFromSender: vi.fn().mockResolvedValue([]),
    };
    vi.mocked(createEmailProvider).mockResolvedValue(provider as never);

    const suggestion = await getSmartSendSuggestion({
      emailAccountId: "acc",
      recipients: ["ann@example.com", "bob@example.com"],
      logger,
      now,
    });

    expect(createEmailProvider).toHaveBeenCalledTimes(1);
    expect(provider.getMessageTimesFromSender).toHaveBeenCalledTimes(2);
    const key = getSmartSendCacheKey("acc", "ann@example.com");
    expect(key).not.toContain("ann");
    expect(redis.set).toHaveBeenCalledWith(key, [], {
      ex: 3 * 24 * 60 * 60,
    });
    expect(suggestion).toMatchObject({
      source: "default",
      timeZone: "Europe/Berlin",
      contacts: ["ann@example.com", "bob@example.com"],
    });
  });

  it("uses cached history without touching the mailbox", async () => {
    const tuesdays = [1, 8, 15].flatMap((day) => [
      new Date(
        `2026-12-${String(day).padStart(2, "0")}T14:10:00+01:00`,
      ).getTime(),
      new Date(
        `2026-12-${String(day).padStart(2, "0")}T14:40:00+01:00`,
      ).getTime(),
    ]);
    vi.mocked(redis.get).mockResolvedValue(tuesdays);

    const suggestion = await getSmartSendSuggestion({
      emailAccountId: "acc",
      recipients: ["ann@example.com"],
      timeZone: "Europe/Berlin",
      logger,
      now,
    });

    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(suggestion).toMatchObject({ source: "history", hour: 14 });
  });

  it("still answers when the cache is down", async () => {
    vi.mocked(redis.get).mockRejectedValue(new Error("cache down"));
    vi.mocked(redis.set).mockRejectedValue(new Error("cache down"));
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessageTimesFromSender: vi.fn().mockResolvedValue([]),
    } as never);
    await expect(
      getSmartSendSuggestion({
        emailAccountId: "acc",
        recipients: ["ann@example.com"],
        logger,
        now,
      }),
    ).resolves.toMatchObject({ source: "default" });
  });

  it("refuses without a recipient other than the user", async () => {
    await expect(
      getSmartSendSuggestion({
        emailAccountId: "acc",
        recipients: ["me@company.example"],
        logger,
        now,
      }),
    ).rejects.toThrow("Add a recipient");
  });
});
