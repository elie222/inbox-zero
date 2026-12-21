import { describe, expect, it, vi } from "vitest";
import type { EmailProvider } from "@/utils/email/types";
import type { InboxMessageRefsQuery } from "./message-refs";
import { countInboxOlderThan } from "./count";

const cutoff = new Date("2026-12-10T00:00:00.000Z");
const OLD = new Date("2026-11-01T00:00:00.000Z");
const NEW = new Date("2026-12-15T00:00:00.000Z");

type FakeMessage = {
  id: string;
  threadId: string;
  date: Date;
  starred?: boolean;
};

function fakeProvider(messages: FakeMessage[], pageSize = 2) {
  const listInboxMessageRefs = vi.fn(
    async ({
      before,
      after,
      starred,
      pageToken,
    }: InboxMessageRefsQuery & { pageToken?: string }) => {
      const matching = messages.filter(
        (message) =>
          (!before || message.date < before) &&
          (!after || message.date >= after) &&
          (!starred || message.starred),
      );
      const start = Number(pageToken ?? 0);
      const page = matching.slice(start, start + pageSize);
      return {
        messages: page.map(({ id, threadId }) => ({ id, threadId })),
        nextPageToken:
          start + pageSize < matching.length
            ? String(start + pageSize)
            : undefined,
      };
    },
  );
  return { listInboxMessageRefs } as unknown as EmailProvider & {
    listInboxMessageRefs: typeof listInboxMessageRefs;
  };
}

const MAILBOX: FakeMessage[] = [
  { id: "m1", threadId: "old", date: OLD },
  { id: "m2", threadId: "old", date: OLD },
  { id: "m3", threadId: "active", date: OLD },
  { id: "m4", threadId: "active", date: NEW },
  { id: "m5", threadId: "starred", date: OLD, starred: true },
  { id: "m6", threadId: "other-old", date: OLD },
];

describe("countInboxOlderThan", () => {
  it("counts conversations with only old inbox mail, keeping starred ones", async () => {
    const result = await countInboxOlderThan({
      emailProvider: fakeProvider(MAILBOX),
      cutoff,
      includeStarred: false,
    });

    expect(result).toEqual({ count: 2, complete: true });
  });

  it("keeps a conversation whose star is on mail outside the inbox", async () => {
    const provider = fakeProvider(MAILBOX);
    await countInboxOlderThan({
      emailProvider: provider,
      cutoff,
      includeStarred: false,
    });

    // Starred anywhere, as the mail list counts a conversation starred.
    expect(provider.listInboxMessageRefs).toHaveBeenCalledWith(
      expect.objectContaining({ starred: true, anyFolder: true }),
    );
  });

  it("counts starred conversations when they are included", async () => {
    const provider = fakeProvider(MAILBOX);
    const result = await countInboxOlderThan({
      emailProvider: provider,
      cutoff,
      includeStarred: true,
    });

    expect(result).toEqual({ count: 3, complete: true });
    expect(provider.listInboxMessageRefs).not.toHaveBeenCalledWith(
      expect.objectContaining({ starred: true }),
    );
  });

  it("reports an incomplete count when the time budget runs out", async () => {
    let clock = 0;
    const provider = fakeProvider(MAILBOX, 1);
    provider.listInboxMessageRefs.mockImplementationOnce(async () => {
      clock = 100;
      return { messages: [], nextPageToken: "1" };
    });

    const result = await countInboxOlderThan({
      emailProvider: provider,
      cutoff,
      includeStarred: true,
      budgetMs: 50,
      now: () => clock,
    });

    expect(result.complete).toBe(false);
  });
});
