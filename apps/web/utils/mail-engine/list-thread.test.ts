import {
  getThreadOtpCode,
  isOtpThread,
} from "@/app/(app)/[emailAccountId]/mail/otp-code";
import { getThreadParticipantNames } from "@/app/(app)/[emailAccountId]/mail/thread-participants";
import { describe, expect, it } from "vitest";
import {
  getListParticipantMessages,
  conversationLabelIds,
  conversationSummaryToListThread,
} from "./list-thread";

describe("conversationSummaryToListThread", () => {
  it("projects inbox unread labels from roles and flags", () => {
    const thread = conversationSummaryToListThread(summary());
    expect(thread.messages[0]?.labelIds).toEqual([
      "INBOX",
      "UNREAD",
      "Label_project",
    ]);
    expect(thread.messages[0]?.headers.from).toBe("Ada <ada@example.com>");
  });

  it("keeps recipients so draft and sent rows can name the other party", () => {
    const thread = conversationSummaryToListThread(
      summary({
        from: "me@example.com",
        messageParticipants: [
          {
            from: "me@example.com",
            to: "Jordan Example <jordan@example.com>",
            isDraft: true,
          },
        ],
        roles: ["draft"],
      }),
    );
    expect(thread.messages[0]?.headers).toMatchObject({
      from: "me@example.com",
      to: "Jordan Example <jordan@example.com>",
    });
    expect(thread.messages[0]?.labelIds).toContain("DRAFT");
  });

  it("projects every conversation sender so mixed threads can name both sides", () => {
    const thread = conversationSummaryToListThread(
      summary({
        from: "me@example.com",
        messageParticipants: [
          {
            from: "Dana Example <dana@example.com>",
            to: "me@example.com",
            isDraft: false,
          },
          {
            from: "me@example.com",
            to: "Dana Example <dana@example.com>",
            isDraft: false,
          },
        ],
      }),
    );
    expect(thread.messages.map((message) => message.headers.from)).toEqual([
      "Dana Example <dana@example.com>",
      "me@example.com",
    ]);
    expect(thread.messages).toHaveLength(2);
  });

  it("names the original recipient when a reminder follows a draft", () => {
    const me = "me@example.com";
    const reminder = "Reminder <reminder@superhuman.com>";
    const thread = conversationSummaryToListThread(
      summary({
        from: reminder,
        roles: ["inbox", "sent", "draft"],
        labelIds: ["DRAFT"],
        messageParticipants: [
          { from: me, to: "Jordan <jordan@example.com>", isDraft: false },
          { from: me, to: "jordan@example.com", isDraft: true },
          { from: reminder, to: me, isDraft: false },
        ],
      }),
    );
    expect(thread.messages).toHaveLength(3);
    expect(thread.messages.at(-1)?.headers.from).toBe(reminder);
    expect(
      getThreadParticipantNames(getListParticipantMessages(thread), me, "me"),
    ).toEqual(["Jordan"]);
    expect(
      thread.messages.filter((m) => m.labelIds?.includes("DRAFT")),
    ).toHaveLength(1);
  });

  it("keeps a row when only the reminder has synced", () => {
    const from = "Reminder <reminder@superhuman.com>";
    const thread = conversationSummaryToListThread(
      summary({
        from,
        messageParticipants: [{ from, to: "me@example.com", isDraft: false }],
      }),
    );
    expect(getListParticipantMessages(thread)[0]?.headers.from).toBe(from);
  });

  it("skips blank senders for names without dropping messages", () => {
    const me = "me@example.com";
    const thread = conversationSummaryToListThread(
      summary({
        roles: ["sent", "draft"],
        messageParticipants: [
          { from: me, to: "Jordan <jordan@example.com>", isDraft: false },
          { from: " ", to: "other@example.com", isDraft: false },
          { from: "", to: "draft@example.com", isDraft: true },
        ],
      }),
    );
    expect(thread.messages).toHaveLength(3);
    expect(
      getThreadParticipantNames(getListParticipantMessages(thread), me, "me"),
    ).toEqual(["Jordan"]);
  });

  it("keeps senders beside the draft badge when the engine only provides thread labels", () => {
    const me = "me@example.com";
    const reminder = "Reminder <reminder@superhuman.com>";
    const thread = conversationSummaryToListThread(
      summary({
        messageParticipants: undefined,
        senders: ["Ada <ada@example.com>", reminder],
        from: reminder,
        to: me,
        roles: ["inbox", "draft"],
        labelIds: ["DRAFT"],
      }),
    );
    expect(
      getThreadParticipantNames(getListParticipantMessages(thread), me, "me"),
    ).toEqual(["Ada"]);
    expect(thread.hasDraft).toBe(true);
    expect(
      thread.messages.some((message) => message.labelIds?.includes("DRAFT")),
    ).toBe(false);
  });

  it.each([
    ["me@example.com", "Jordan"],
    ["Ada <ada@example.com>", "Ada"],
  ])("keeps the only known recipient as a fallback after %s on older snapshots", (from, name) => {
    const thread = conversationSummaryToListThread(
      summary({
        messageParticipants: undefined,
        senders: [from],
        from: "",
        to: "Jordan <jordan@example.com>",
        roles: ["inbox", "draft"],
      }),
    );
    expect(
      thread.messages.map(({ headers: { from, to } }) => ({ from, to })),
    ).toEqual([
      { from, to: "" },
      { from: "", to: "Jordan <jordan@example.com>" },
    ]);
    expect(
      getThreadParticipantNames(
        getListParticipantMessages(thread),
        "me@example.com",
        "me",
      ),
    ).toEqual([name]);
  });

  it("keeps the fallback sender when an older draft has only whitespace for a recipient", () => {
    const thread = conversationSummaryToListThread(
      summary({
        messageParticipants: undefined,
        senders: ["Reminder <reminder@superhuman.com>"],
        from: "",
        to: "  \t ",
        roles: ["inbox", "draft"],
      }),
    );
    expect(
      getThreadParticipantNames(
        getListParticipantMessages(thread),
        "me@example.com",
        "me",
      ),
    ).toEqual(["Reminder"]);
  });

  it("handles messages with missing from or to headers without throwing", () => {
    const thread = {
      hasDraft: true,
      participantMessages: [
        {
          headers: {
            from: undefined as unknown as string,
            to: "Jordan <jordan@example.com>",
          },
          labelIds: ["INBOX"],
        },
        {
          headers: {
            from: "",
            to: undefined as unknown as string,
          },
          labelIds: ["INBOX"],
        },
      ],
      messages: [
        {
          id: "m-1",
          threadId: "c-1",
          snippet: "",
          subject: "Hello",
          date: "2026-12-24T00:00:00.000Z",
          internalDate: "1798070400000",
          labelIds: ["INBOX"],
          hasAttachment: false,
          headers: {
            from: "Ada <ada@example.com>",
            to: undefined as unknown as string,
            date: "2026-12-24T00:00:00.000Z",
            subject: "Hello",
          },
        },
      ],
    };

    const participants = getListParticipantMessages(thread);
    expect(
      getThreadParticipantNames(participants, "me@example.com", "me"),
    ).toEqual(["Ada"]);
  });

  it("reads a snapshot from an engine without per-message participants", () => {
    const thread = conversationSummaryToListThread(
      summary({
        messageParticipants: undefined,
        senders: [],
        from: "me@example.com",
        to: "Jordan <jordan@example.com>",
        roles: ["draft"],
      }),
    );
    expect(thread.hasDraft).toBe(true);
    expect(
      getThreadParticipantNames(thread.messages, "me@example.com", "me"),
    ).toEqual(["Jordan"]);
  });

  it.each([
    true,
    false,
  ])("keeps sign-in threads visible without offering a code from a draft preview (per-message data: %s)", (hasParticipants) => {
    const thread = conversationSummaryToListThread(
      summary({
        subject: "Your login code",
        preview: "Code: 123456",
        roles: ["inbox", "draft"],
        senders: ["ada@example.com", "me@example.com"],
        previewMessage: hasParticipants
          ? { subject: "Re: Your login code", labelIds: [], isDraft: true }
          : undefined,
        messageParticipants: hasParticipants
          ? [
              { from: "ada@example.com", to: "me@example.com", isDraft: false },
              { from: "me@example.com", to: "ada@example.com", isDraft: true },
            ]
          : undefined,
      }),
    );
    expect(getThreadOtpCode(thread, {})).toBeNull();
    expect(isOtpThread(thread, {})).toBe(true);
  });

  it.each([
    { subject: "Your login code", labelIds: [] },
    { subject: "Account", labelIds: ["Label_otp"] },
  ])("keeps earlier sign-in mail visible without copying a later invoice number ($subject)", ({
    subject,
    labelIds,
  }) => {
    const thread = conversationSummaryToListThread(
      summary({
        subject,
        labelIds,
        preview: "Invoice 123456",
        previewMessage: { subject: "Invoice", labelIds: [], isDraft: false },
        roles: ["inbox"],
        messageParticipants: [
          { from: "ada@example.com", to: "me@example.com", isDraft: false },
          { from: "ada@example.com", to: "me@example.com", isDraft: false },
        ],
      }),
    );
    const labels = { Label_otp: { id: "Label_otp", name: "OTP" } };
    expect(getThreadOtpCode(thread, labels)).toBeNull();
    expect(isOtpThread(thread, labels)).toBe(true);
  });

  it("keeps a received code visible and copyable after an older draft", () => {
    const thread = conversationSummaryToListThread(
      summary({
        subject: "Account",
        previewMessage: {
          subject: "Your login code",
          labelIds: [],
          isDraft: false,
        },
        preview: "Code: 123456",
        roles: ["inbox", "draft"],
        messageParticipants: [
          { from: "me@example.com", to: "ada@example.com", isDraft: true },
          { from: "ada@example.com", to: "me@example.com", isDraft: false },
        ],
      }),
    );
    expect(getThreadOtpCode(thread, {})).toBe("123456");
    expect(isOtpThread(thread, {})).toBe(true);
    expect(thread.hasDraft).toBe(true);
  });

  it("uses the preview's own OTP label when the subject is ordinary", () => {
    const thread = conversationSummaryToListThread(
      summary({
        subject: "Account",
        preview: "Code: 123456",
        previewMessage: {
          subject: "Account",
          labelIds: ["Label_otp"],
          isDraft: false,
        },
      }),
    );
    const labels = { Label_otp: { id: "Label_otp", name: "OTP" } };
    expect(getThreadOtpCode(thread, labels)).toBe("123456");
  });

  it("keeps older sign-in summaries visible without copying an unverified number", () => {
    const thread = conversationSummaryToListThread(
      summary({
        subject: "Your login code",
        preview: "Invoice 123456",
        messageParticipants: undefined,
      }),
    );
    expect(getThreadOtpCode(thread, {})).toBeNull();
    expect(isOtpThread(thread, {})).toBe(true);
  });

  it("attaches combined-account identity when provided", () => {
    const account = {
      id: "acc-2",
      email: "two@example.com",
      name: null,
      image: null,
    };
    const thread = conversationSummaryToListThread(summary(), account);
    expect(thread).toMatchObject({ account });
  });
});

describe("conversationLabelIds", () => {
  it("does not invent unread or starred labels", () => {
    expect(
      conversationLabelIds(
        summary({ unread: false, starred: false, labelIds: [] }),
      ),
    ).toEqual(["INBOX"]);
  });
});

function summary(
  overrides: Partial<Parameters<typeof conversationLabelIds>[0]> = {},
) {
  return {
    key: { accountId: "acc-1", conversationId: "c-1" },
    subject: "Hello",
    preview: "Hi",
    from: "Ada <ada@example.com>",
    to: "me@example.com",
    senders: ["Ada <ada@example.com>"],
    messageParticipants: [
      { from: "Ada <ada@example.com>", to: "me@example.com", isDraft: false },
    ],
    latestMessageAtMs: 1_700_000_000_000,
    unread: true,
    starred: false,
    hasAttachments: false,
    labelIds: ["Label_project"],
    roles: ["inbox" as const],
    pendingOperationIds: [],
    ...overrides,
  };
}
