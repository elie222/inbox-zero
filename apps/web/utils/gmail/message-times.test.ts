import { describe, expect, it, vi } from "vitest";
import type { gmail_v1 } from "@googleapis/gmail";
import { getGmailMessageTimesFromSender } from "./message-times";

vi.mock("server-only", () => ({}));

function gmailWith(messages: Record<string, gmail_v1.Schema$Message>) {
  const list = vi.fn().mockResolvedValue({
    data: {
      messages: Object.keys(messages).map((id) => ({ id, threadId: id })),
    },
  });
  const get = vi.fn(async ({ id }: { id: string }) => ({ data: messages[id] }));
  return {
    gmail: { users: { messages: { list, get } } } as unknown as gmail_v1.Gmail,
    list,
    get,
  };
}

describe("getGmailMessageTimesFromSender", () => {
  it("lists the sender's mail and reads only the headers it needs", async () => {
    const { gmail, list, get } = gmailWith({
      a: {
        internalDate: "1765000000000",
        payload: {
          headers: [
            { name: "From", value: "Ann <ann@example.com>" },
            { name: "In-Reply-To", value: "<x@example.com>" },
          ],
        },
      },
      b: {
        internalDate: "1765100000000",
        payload: { headers: [{ name: "from", value: "ann@example.com" }] },
      },
      c: { internalDate: "not a date", payload: { headers: [] } },
    });

    const times = await getGmailMessageTimesFromSender(gmail, {
      senderEmail: "ann@example.com",
      maxResults: 20,
      after: new Date(1_700_000_000_000),
    });

    expect(times).toEqual([
      {
        timestamp: 1_765_000_000_000,
        from: "Ann <ann@example.com>",
        isReply: true,
      },
      { timestamp: 1_765_100_000_000, from: "ann@example.com", isReply: false },
    ]);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        maxResults: 20,
        q: "from:ann@example.com after:1699999999 -label:DRAFT",
      }),
    );
    for (const [request] of get.mock.calls)
      expect(request).toMatchObject({
        format: "metadata",
        metadataHeaders: ["From", "In-Reply-To"],
      });
  });
});
