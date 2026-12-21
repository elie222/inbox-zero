import { describe, expect, it } from "vitest";
import {
  conversationAwaitsReply,
  conversationMatchesPredicate,
  type EffectiveMessage,
} from "./query-semantics";

describe("mailbox predicates", () => {
  it("treats archive as a conversation with no inbox, trash, or spam members", () => {
    expect(
      conversationMatchesPredicate(
        [message({ roles: ["sent"] }), message({ roles: [] })],
        { kind: "mailbox", mailbox: "archive" },
      ),
    ).toBe(true);
    expect(
      conversationMatchesPredicate(
        [message({ roles: ["inbox"] }), message({ roles: ["sent"] })],
        { kind: "mailbox", mailbox: "archive" },
      ),
    ).toBe(false);
  });

  it("keeps a conversation out of all mail when any message is trash or spam", () => {
    expect(
      conversationMatchesPredicate(
        [message({ roles: ["inbox"] }), message({ roles: ["trash"] })],
        { kind: "mailbox", mailbox: "all" },
      ),
    ).toBe(false);
    expect(
      conversationMatchesPredicate(
        [message({ roles: ["inbox"] }), message({ roles: ["sent"] })],
        { kind: "mailbox", mailbox: "all" },
      ),
    ).toBe(true);
  });

  it("matches provider draft-role messages, not local composition drafts", () => {
    expect(
      conversationMatchesPredicate([message({ roles: ["draft"] })], {
        kind: "mailbox",
        mailbox: "drafts",
      }),
    ).toBe(true);
  });

  it("keeps a conversation in drafts only through drafts that aren't excluded", () => {
    const withoutSending = {
      kind: "all",
      predicates: [
        { kind: "mailbox", mailbox: "drafts" },
        { kind: "not", predicate: { kind: "message", ids: ["d-sending"] } },
      ],
    } as const;
    expect(
      conversationMatchesPredicate(
        [
          message({ messageId: "m-1", roles: ["inbox"] }),
          message({ messageId: "d-sending", roles: ["draft"] }),
        ],
        withoutSending,
      ),
    ).toBe(false);
    expect(
      conversationMatchesPredicate(
        [
          message({ messageId: "d-sending", roles: ["draft"] }),
          message({ messageId: "d-kept", roles: ["draft"] }),
        ],
        withoutSending,
      ),
    ).toBe(true);
  });

  it("matches snoozed mail until the timestamp elapses", () => {
    expect(
      conversationMatchesPredicate(
        [message({ roles: ["inbox"], snoozedUntilMs: Date.now() + 60_000 })],
        { kind: "mailbox", mailbox: "snoozed" },
      ),
    ).toBe(true);
    expect(
      conversationMatchesPredicate(
        [message({ roles: ["inbox"], snoozedUntilMs: Date.now() - 1 })],
        { kind: "mailbox", mailbox: "snoozed" },
      ),
    ).toBe(false);
  });
});

describe("awaiting reply", () => {
  const theirs = (messageId: string, receivedAtMs: number) =>
    message({ messageId, receivedAtMs, roles: ["inbox"] });
  const mine = (messageId: string, receivedAtMs: number) =>
    message({ messageId, receivedAtMs, roles: ["sent"] });

  it("matches a conversation whose newest message is one the account sent", () => {
    expect(conversationAwaitsReply([theirs("m1", 1), mine("m2", 2)])).toBe(
      true,
    );
    expect(conversationAwaitsReply([mine("m1", 1)])).toBe(true);
  });

  it("drops the conversation once an answer arrives", () => {
    expect(
      conversationAwaitsReply([
        theirs("m1", 1),
        mine("m2", 2),
        theirs("m3", 3),
      ]),
    ).toBe(false);
  });

  it("ignores drafts, Trash and Spam when finding the newest message", () => {
    expect(
      conversationAwaitsReply([
        mine("m1", 1),
        message({ messageId: "d1", receivedAtMs: 5, roles: ["draft"] }),
        message({ messageId: "t1", receivedAtMs: 6, roles: ["trash"] }),
        message({ messageId: "s1", receivedAtMs: 7, roles: ["spam"] }),
      ]),
    ).toBe(true);
    expect(
      conversationAwaitsReply([
        message({ messageId: "d1", receivedAtMs: 5, roles: ["draft"] }),
      ]),
    ).toBe(false);
  });

  it("breaks a tie on the time by the higher message id", () => {
    expect(conversationAwaitsReply([theirs("a", 1), mine("b", 1)])).toBe(true);
    expect(conversationAwaitsReply([mine("a", 1), theirs("b", 1)])).toBe(false);
  });

  it("holds for every message of the conversation inside a combined filter", () => {
    const inboxAwaiting = {
      kind: "all",
      predicates: [{ kind: "role", role: "inbox" }, { kind: "awaiting_reply" }],
    } as const;
    // The inbox message carries the role, the sent one makes it awaiting.
    expect(
      conversationMatchesPredicate(
        [theirs("m1", 1), mine("m2", 2)],
        inboxAwaiting,
      ),
    ).toBe(true);
    expect(
      conversationMatchesPredicate(
        [theirs("m1", 1), mine("m2", 2), theirs("m3", 3)],
        inboxAwaiting,
      ),
    ).toBe(false);
  });

  it("narrows to conversations holding one of the given messages", () => {
    const tracked = {
      kind: "all",
      predicates: [
        { kind: "awaiting_reply" },
        {
          kind: "not",
          predicate: {
            kind: "no_matching_message",
            predicate: { kind: "message", ids: ["m2"] },
          },
        },
      ],
    } as const;
    expect(
      conversationMatchesPredicate([theirs("m1", 1), mine("m2", 2)], tracked),
    ).toBe(true);
    expect(
      conversationMatchesPredicate([theirs("m1", 1), mine("m9", 2)], tracked),
    ).toBe(false);
  });
});

function message(
  fields: Partial<EffectiveMessage> & { roles: EffectiveMessage["roles"] },
): EffectiveMessage {
  return {
    accountId: "acc-1",
    messageId: "m1",
    conversationId: "c1",
    subject: "Subject",
    preview: "Preview",
    from: "ada@example.com",
    to: ["me@example.com"],
    cc: [],
    receivedAtMs: 1,
    read: false,
    starred: false,
    folderId: "inbox",
    inboxSection: null,
    labelIds: [],
    categoryIds: [],
    hasAttachments: false,
    pendingOperationIds: [],
    ...fields,
  };
}
