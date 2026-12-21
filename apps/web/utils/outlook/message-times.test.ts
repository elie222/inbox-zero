import { describe, expect, it } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import type { OutlookClient } from "@/utils/outlook/client";
import { getOutlookMessageTimesFromSender } from "./message-times";

function clientWith(value: unknown[]) {
  const calls: { filter?: string; select?: string; top?: number } = {};
  const builder = {
    filter: (filter: string) => {
      calls.filter = decodeURIComponent(filter);
      return builder;
    },
    select: (select: string) => {
      calls.select = select;
      return builder;
    },
    top: (top: number) => {
      calls.top = top;
      return builder;
    },
    get: async () => ({ value }),
  };
  const client = {
    getClient: () => ({ api: () => builder }),
  } as unknown as OutlookClient;
  return { client, calls };
}

describe("getOutlookMessageTimesFromSender", () => {
  it("selects only the received time, sender and headers, never the body", async () => {
    const { client, calls } = clientWith([
      {
        receivedDateTime: "2026-12-01T10:00:00Z",
        from: { emailAddress: { address: "ann@example.com" } },
        internetMessageHeaders: [{ name: "In-Reply-To", value: "<x>" }],
      },
      {
        receivedDateTime: "2026-12-02T10:00:00Z",
        from: { emailAddress: { address: "ann@example.com" } },
      },
      { receivedDateTime: null },
    ]);

    const times = await getOutlookMessageTimesFromSender(
      client,
      {
        senderEmail: "ann@example.com",
        maxResults: 20,
        after: new Date("2025-12-01T00:00:00Z"),
      },
      createTestLogger(),
    );

    expect(times).toEqual([
      {
        timestamp: Date.parse("2026-12-01T10:00:00Z"),
        from: "ann@example.com",
        isReply: true,
      },
      {
        timestamp: Date.parse("2026-12-02T10:00:00Z"),
        from: "ann@example.com",
        isReply: false,
      },
    ]);
    expect(calls.select).toBe("receivedDateTime,from,internetMessageHeaders");
    expect(calls.top).toBe(20);
    expect(calls.filter).toContain(
      "from/emailAddress/address eq 'ann@example.com'",
    );
    expect(calls.filter).toContain(
      "receivedDateTime gt 2025-12-01T00:00:00.000Z",
    );
  });
});
