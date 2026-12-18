import { describe, expect, it } from "vitest";
import {
  type EffectiveMessage,
  conversationMatchesPredicate,
  messageMatchesPredicate,
} from "@inboxzero/mail-core/query-semantics";
import {
  mailSplitToThreadsQuery,
  otherMailSplitQuery,
} from "@/utils/split-inbox/split-query";
import {
  noReplyFilterClauses,
  threadsQueryToPredicate,
  withPredicateClauses,
} from "./threads-query";

describe("threadsQueryToPredicate", () => {
  it("keeps inbox mail sent to a recipient split's domain in that split, not Other", () => {
    const split = {
      id: "rakazo",
      name: "Rakazo",
      matchAll: true,
      filters: [{ kind: "TO" as const, value: "@rakazo.com" }],
    };
    const inSplit = threadsQueryToPredicate(mailSplitToThreadsQuery(split));
    const inMatchAny = threadsQueryToPredicate(
      mailSplitToThreadsQuery({
        ...split,
        matchAll: false,
        filters: [...split.filters, { kind: "FROM", value: "a@b.com" }],
      }),
    );
    const inOther = threadsQueryToPredicate(otherMailSplitQuery([split]));

    const ccRakazo = inboxMessage({ cc: ["Team <hello@rakazo.com>"] });
    const unrelated = inboxMessage({ to: ["me@example.com"] });
    for (const predicate of [inSplit, inMatchAny]) {
      expect(messageMatchesPredicate(ccRakazo, predicate)).toBe(true);
      expect(messageMatchesPredicate(unrelated, predicate)).toBe(false);
    }
    expect(messageMatchesPredicate(ccRakazo, inOther)).toBe(false);
    expect(messageMatchesPredicate(unrelated, inOther)).toBe(true);
    expect(conversationMatchesPredicate([ccRakazo, unrelated], inOther)).toBe(
      false,
    );
    expect(
      conversationMatchesPredicate(
        [unrelated, { ...ccRakazo, roles: ["sent"], labelIds: ["SENT"] }],
        inOther,
      ),
    ).toBe(true);
  });

  it("matches subject and Cc splits locally the way the provider query does", () => {
    const split = {
      id: "reports",
      name: "Reports",
      matchAll: true,
      filters: [
        { kind: "SUBJECT" as const, value: "Weekly Report" },
        { kind: "CC" as const, value: "@example.org" },
      ],
    };
    const inSplit = threadsQueryToPredicate(mailSplitToThreadsQuery(split));
    const inOther = threadsQueryToPredicate(otherMailSplitQuery([split]));

    const matching = inboxMessage({
      subject: "Re: weekly report, week 12",
      cc: ["Lead <lead@example.org>"],
    });
    const toOnly = inboxMessage({
      subject: "Weekly report",
      to: ["lead@example.org"],
    });
    expect(messageMatchesPredicate(matching, inSplit)).toBe(true);
    expect(messageMatchesPredicate(toOnly, inSplit)).toBe(false);
    expect(messageMatchesPredicate(matching, inOther)).toBe(false);
    expect(messageMatchesPredicate(toOnly, inOther)).toBe(true);

    const anyOf = threadsQueryToPredicate(
      mailSplitToThreadsQuery({ ...split, matchAll: false }),
    );
    expect(messageMatchesPredicate(toOnly, anyOf)).toBe(true);
    expect(
      messageMatchesPredicate(inboxMessage({ subject: "Lunch" }), anyOf),
    ).toBe(false);
  });

  it("maps unread inbox queries onto a same-message all-predicate", () => {
    expect(threadsQueryToPredicate({ type: "unread" })).toEqual({
      kind: "all",
      predicates: [
        { kind: "role", role: "inbox" },
        { kind: "read", value: false },
      ],
    });
  });

  it("maps Outlook inbox sections onto an inbox section predicate", () => {
    expect(
      threadsQueryToPredicate({ type: "inbox", inboxSection: "focused" }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "mailbox", mailbox: "inbox" },
        { kind: "inbox_section", section: "focused" },
      ],
    });
  });

  it("maps match-any Outlook inbox section leaves without treating them as unread", () => {
    expect(
      threadsQueryToPredicate({
        type: "inbox",
        anyOf: [{ inboxSection: "other" }],
      }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "mailbox", mailbox: "inbox" },
        {
          kind: "any",
          predicates: [{ kind: "inbox_section", section: "other" }],
        },
      ],
    });
  });

  it("maps Gmail category types onto category membership, without Trash or Spam", () => {
    const predicate = threadsQueryToPredicate({ type: "CATEGORY_PROMOTIONS" });
    expect(predicate).toEqual({
      kind: "all",
      predicates: [
        {
          kind: "membership",
          membership: "category",
          id: "CATEGORY_PROMOTIONS",
        },
        { kind: "mailbox", mailbox: "all" },
      ],
    });
    const promotion = { categoryIds: ["CATEGORY_PROMOTIONS"] };
    expect(messageMatchesPredicate(inboxMessage(promotion), predicate)).toBe(
      true,
    );
    for (const role of ["trash", "spam"] as const) {
      expect(
        messageMatchesPredicate(
          inboxMessage({
            ...promotion,
            roles: [role],
            labelIds: [role.toUpperCase()],
          }),
          predicate,
        ),
      ).toBe(false);
    }
  });

  it("maps split labelIds onto the same-message inbox and category predicates", () => {
    expect(
      threadsQueryToPredicate({
        labelIds: ["INBOX", "CATEGORY_PROMOTIONS"],
      }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "role", role: "inbox" },
        {
          kind: "membership",
          membership: "category",
          id: "CATEGORY_PROMOTIONS",
        },
      ],
    });
  });

  it("maps starred split labelIds onto the starred flag, not a STARRED label", () => {
    expect(threadsQueryToPredicate({ labelIds: ["INBOX", "STARRED"] })).toEqual(
      {
        kind: "all",
        predicates: [
          { kind: "role", role: "inbox" },
          { kind: "starred", value: true },
        ],
      },
    );
  });

  it("ORs anyLabelIds on top of required inbox membership", () => {
    expect(
      threadsQueryToPredicate({
        labelIds: ["INBOX"],
        anyLabelIds: ["Label_users", "Label_customers"],
      }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "role", role: "inbox" },
        {
          kind: "any",
          predicates: [
            { kind: "membership", membership: "label", id: "Label_users" },
            { kind: "membership", membership: "label", id: "Label_customers" },
          ],
        },
      ],
    });
  });

  it("excludes Gmail category splits from Other using category membership", () => {
    const predicate = threadsQueryToPredicate({
      type: "inbox",
      excludeSplits: [
        {
          matchAll: true,
          filters: [{ kind: "CATEGORY", value: "CATEGORY_PROMOTIONS" }],
        },
      ],
    });
    expect(
      messageMatchesPredicate(
        inboxMessage({ categoryIds: ["CATEGORY_PROMOTIONS"] }),
        predicate,
      ),
    ).toBe(false);
    expect(messageMatchesPredicate(inboxMessage({}), predicate)).toBe(true);
  });

  it("excludes age splits by received date rather than as a label", () => {
    const predicate = threadsQueryToPredicate(
      {
        type: "inbox",
        excludeSplits: [
          { matchAll: true, filters: [{ kind: "OLDER_THAN", value: "1w" }] },
        ],
      },
      new Date("2026-01-08T00:00:00Z"),
    );
    const cutoff = Date.parse("2026-01-01T00:00:00Z");
    expect(
      messageMatchesPredicate(
        inboxMessage({ receivedAtMs: cutoff - 1 }),
        predicate,
      ),
    ).toBe(false);
    expect(
      messageMatchesPredicate(
        inboxMessage({ receivedAtMs: cutoff }),
        predicate,
      ),
    ).toBe(true);
  });

  it("keeps a user label's membership top-level when combined with other filters", () => {
    expect(
      threadsQueryToPredicate({ labelId: "Label_news", fromEmail: "a@x.com" }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "address", field: "from", value: "a@x.com", match: "address" },
        { kind: "membership", membership: "label", id: "Label_news" },
        { kind: "mailbox", mailbox: "all" },
      ],
    });
  });

  it("maps free-text search to a text predicate", () => {
    expect(threadsQueryToPredicate({ q: "invoice" })).toEqual({
      kind: "text",
      field: "any",
      value: "invoice",
      match: "term",
    });
  });

  it("maps subject, from and to operators onto structured predicates", () => {
    expect(
      threadsQueryToPredicate({
        q: 'from:alice@example.com to:bob@example.com subject:"Archive Action Message" has:attachment invoice',
      }),
    ).toEqual({
      kind: "all",
      predicates: [
        {
          kind: "text",
          field: "subject",
          value: "Archive Action Message",
          match: "phrase",
        },
        {
          kind: "address",
          field: "from",
          value: "alice@example.com",
          match: "address",
        },
        {
          kind: "address",
          field: "to",
          value: "bob@example.com",
          match: "address",
        },
        { kind: "has_attachment", value: true },
        { kind: "text", field: "any", value: "invoice", match: "term" },
      ],
    });
  });

  it.each([
    "to:ada@example.com to:grace@example.com",
    "(to:ada@example.com) (to:grace@example.com)",
    'to:"ada@example.com" to:"grace@example.com"',
  ])("extracts every recipient operator: %s", (q) => {
    expect(threadsQueryToPredicate({ q })).toEqual({
      kind: "all",
      predicates: [
        {
          kind: "address",
          field: "to",
          value: "ada@example.com",
          match: "address",
        },
        {
          kind: "address",
          field: "to",
          value: "grace@example.com",
          match: "address",
        },
      ],
    });
  });

  it("leaves recipient operators inside quoted text in the phrase", () => {
    expect(
      threadsQueryToPredicate({
        q: 'to:ada@example.com "sent to:grace@example.com"',
      }),
    ).toEqual({
      kind: "all",
      predicates: [
        {
          kind: "address",
          field: "to",
          value: "ada@example.com",
          match: "address",
        },
        {
          kind: "text",
          field: "any",
          value: '"sent to:grace@example.com"',
          match: "term",
        },
      ],
    });
  });

  it("maps the Outlook attachment operator onto the attachment predicate", () => {
    expect(threadsQueryToPredicate({ q: "hasattachments:true" })).toEqual({
      kind: "has_attachment",
      value: true,
    });
    expect(
      threadsQueryToPredicate({ q: "invoice hasattachments:yes" }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "has_attachment", value: true },
        { kind: "text", field: "any", value: "invoice", match: "term" },
      ],
    });
  });

  it("negates the attachment predicate for hasattachments:false", () => {
    expect(
      threadsQueryToPredicate({ q: "invoice hasattachments:false" }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "has_attachment", value: false },
        { kind: "text", field: "any", value: "invoice", match: "term" },
      ],
    });
  });

  it("keeps an attachment operator with an uninterpretable value as text", () => {
    expect(
      threadsQueryToPredicate({ q: "invoice hasattachments:maybe" }),
    ).toEqual({
      kind: "text",
      field: "any",
      value: "invoice hasattachments:maybe",
      match: "term",
    });
  });

  it("reads operators inside a parenthesized group without leaving the parens as text", () => {
    expect(threadsQueryToPredicate({ q: "(hasattachments:true)" })).toEqual({
      kind: "has_attachment",
      value: true,
    });
    expect(threadsQueryToPredicate({ q: "(subject:invoice)" })).toEqual({
      kind: "text",
      field: "subject",
      value: "invoice",
      match: "phrase",
    });
  });

  it("leaves operators inside a quoted phrase in the phrase", () => {
    expect(
      threadsQueryToPredicate({
        q: '"looking for hasattachments:true in email"',
      }),
    ).toEqual({
      kind: "text",
      field: "any",
      value: '"looking for hasattachments:true in email"',
      match: "term",
    });
  });

  it("keeps parens inside a quoted phrase", () => {
    expect(threadsQueryToPredicate({ q: '"invoice (paid)"' })).toEqual({
      kind: "text",
      field: "any",
      value: '"invoice (paid)"',
      match: "term",
    });
    expect(
      threadsQueryToPredicate({ q: '(hasattachments:true) "invoice (paid)"' }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "has_attachment", value: true },
        {
          kind: "text",
          field: "any",
          value: '"invoice (paid)"',
          match: "term",
        },
      ],
    });
  });
});

function inboxMessage(fields: Partial<EffectiveMessage>): EffectiveMessage {
  return {
    accountId: "acc-1",
    messageId: "m1",
    conversationId: "c1",
    subject: "Subject",
    preview: "Preview",
    from: "ada@example.com",
    to: [],
    cc: [],
    receivedAtMs: 1,
    read: false,
    starred: false,
    folderId: "inbox",
    inboxSection: null,
    roles: ["inbox"],
    labelIds: ["INBOX"],
    categoryIds: [],
    hasAttachments: false,
    pendingOperationIds: [],
    ...fields,
  };
}

describe("noReplyFilterClauses", () => {
  it("falls back to the newest message being the account's own without tracking", () => {
    expect(noReplyFilterClauses(undefined)).toEqual([
      { kind: "awaiting_reply" },
    ]);
    expect(
      noReplyFilterClauses({ trackingEnabled: false, messageIds: ["m-1"] }),
    ).toEqual([{ kind: "awaiting_reply" }]);
  });

  it("keeps only conversations the reply tracker still marks as awaiting", () => {
    expect(
      noReplyFilterClauses({ trackingEnabled: true, messageIds: ["m-2"] }),
    ).toEqual([
      { kind: "awaiting_reply" },
      {
        kind: "not",
        predicate: {
          kind: "no_matching_message",
          predicate: { kind: "message", ids: ["m-2"] },
        },
      },
    ]);
  });

  it("matches the inbox conversation whose tracked reply is still unanswered", () => {
    const predicate = withPredicateClauses(
      threadsQueryToPredicate({ type: "inbox" }),
      noReplyFilterClauses({ trackingEnabled: true, messageIds: ["m-sent"] }),
    );
    const theirs = inboxMessage({ messageId: "m-in", roles: ["inbox"] });
    const mine = inboxMessage({
      messageId: "m-sent",
      roles: ["sent"],
      receivedAtMs: 2,
    });
    const answer = inboxMessage({
      messageId: "m-answer",
      roles: ["inbox"],
      receivedAtMs: 3,
    });
    expect(conversationMatchesPredicate([theirs, mine], predicate)).toBe(true);
    expect(
      conversationMatchesPredicate([theirs, mine, answer], predicate),
    ).toBe(false);
    expect(
      conversationMatchesPredicate(
        [theirs, { ...mine, messageId: "m-untracked" }],
        predicate,
      ),
    ).toBe(false);
  });
});

describe("withPredicateClauses", () => {
  it("keeps one flat all so the store can start from the view's index", () => {
    expect(
      withPredicateClauses({ kind: "mailbox", mailbox: "inbox" }, [
        { kind: "awaiting_reply" },
      ]),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "mailbox", mailbox: "inbox" },
        { kind: "awaiting_reply" },
      ],
    });
    expect(
      withPredicateClauses(
        {
          kind: "all",
          predicates: [
            { kind: "role", role: "inbox" },
            { kind: "read", value: false },
          ],
        },
        [{ kind: "awaiting_reply" }],
      ),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "role", role: "inbox" },
        { kind: "read", value: false },
        { kind: "awaiting_reply" },
      ],
    });
  });

  it("returns the predicate unchanged without clauses", () => {
    const predicate = { kind: "role", role: "inbox" } as const;
    expect(withPredicateClauses(predicate, [])).toBe(predicate);
  });
});
