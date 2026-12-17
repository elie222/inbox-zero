import { describe, expect, it } from "vitest";
import type { ListThread } from "./types";
import {
  mergeThreads,
  pickRecentConversations,
  SENDER_RECENT_CONVERSATIONS_LIMIT,
} from "./use-sender-recent-conversations";

describe("pickRecentConversations", () => {
  it("keeps the newest five, leaving the open conversation out", () => {
    const threads = [1, 2, 3, 4, 5, 6, 7].map((day) =>
      thread(`thread-${day}`, `Subject ${day}`, Date.UTC(2026, 0, day)),
    );

    const conversations = pickRecentConversations(threads, "thread-7");

    expect(conversations).toHaveLength(SENDER_RECENT_CONVERSATIONS_LIMIT);
    expect(conversations.map((conversation) => conversation.threadId)).toEqual([
      "thread-6",
      "thread-5",
      "thread-4",
      "thread-3",
      "thread-2",
    ]);
    expect(conversations[0]).toMatchObject({
      subject: "Subject 6",
      snippet: "Snippet thread-6",
      messageCount: 1,
      date: new Date(Date.UTC(2026, 0, 6)),
    });
  });

  it("copes with a conversation that has no date", () => {
    const [conversation] = pickRecentConversations([
      thread("thread-1", "No date", Number.NaN),
    ]);

    expect(conversation.date).toBeNull();
  });

  it("returns nothing for a response without threads", () => {
    expect(pickRecentConversations(undefined)).toEqual([]);
  });
});

describe("mergeThreads", () => {
  it("keeps each thread once, preferring the copy with more messages", () => {
    const short = thread("thread-1", "A", Date.UTC(2026, 0, 1));
    const long = {
      ...short,
      messages: [...short.messages, { ...short.messages[0], id: "second" }],
    } as ListThread;
    const other = thread("thread-2", "B", Date.UTC(2026, 0, 2));

    const merged = mergeThreads([short], [other, long], undefined);

    expect(merged.map((item) => item.id)).toEqual(["thread-1", "thread-2"]);
    expect(merged[0].messages).toHaveLength(2);
  });
});

function thread(id: string, subject: string, time: number): ListThread {
  const internalDate = Number.isNaN(time) ? "" : String(time);
  return {
    id,
    messageIds: [`${id}-message`],
    snippet: `Snippet ${id}`,
    plan: undefined,
    plans: [],
    participantMessages: undefined,
    messages: [
      {
        id: `${id}-message`,
        threadId: id,
        snippet: `Snippet ${id}`,
        subject,
        date: "",
        internalDate,
        labelIds: ["INBOX"],
        parentFolderId: undefined,
        hasAttachment: false,
        headers: {
          from: "Sender <sender@example.com>",
          to: "me@example.com",
          date: "",
          subject,
        },
      },
    ],
  } as ListThread;
}
