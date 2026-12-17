import { describe, expect, it } from "vitest";
import { getMockParsedMessage } from "@/__tests__/mocks/email-provider.mock";
import {
  ActionType,
  ExecutedRuleStatus,
  MailNotificationMode,
  SystemType,
} from "@/generated/prisma/enums";
import {
  decideNewMailNotification,
  effectiveNotificationMode,
  isHighPriorityOutcome,
  type NotifySplit,
  pushNotifiesWithoutRules,
} from "@/utils/notifications/new-mail-notification";

const now = new Date("2026-12-17T10:00:00Z");
const toReply = {
  status: ExecutedRuleStatus.APPLIED,
  rule: { systemType: SystemType.TO_REPLY },
};
const newsletter = {
  status: ExecutedRuleStatus.APPLIED,
  rule: { systemType: SystemType.NEWSLETTER },
};
const billingSplit: NotifySplit = {
  matchAll: true,
  filters: [{ kind: "FROM", value: "@billing.example.com" }],
};

function message(
  overrides: {
    labelIds?: string[];
    from?: string;
    inboxSection?: "focused" | "other";
  } = {},
) {
  return getMockParsedMessage({
    labelIds: overrides.labelIds ?? ["INBOX", "UNREAD"],
    inboxSection: overrides.inboxSection,
    internalDate: String(now.getTime() - 60_000),
    headers: {
      from: overrides.from ?? "Ada <ada@example.com>",
      to: "me@example.com",
      subject: "Hello",
      date: now.toISOString(),
    },
  });
}

describe("isHighPriorityOutcome", () => {
  it("counts To Reply and rules that mark mail important", () => {
    expect(isHighPriorityOutcome([toReply])).toBe(true);
    expect(isHighPriorityOutcome([newsletter])).toBe(false);
    expect(
      isHighPriorityOutcome([
        {
          ...newsletter,
          actionItems: [{ type: ActionType.LABEL, labelId: "IMPORTANT" }],
        },
      ]),
    ).toBe(true);
    expect(
      isHighPriorityOutcome([
        {
          ...newsletter,
          actionItems: [{ type: ActionType.LABEL, label: "important" }],
        },
      ]),
    ).toBe(true);
  });

  it("ignores skipped and already-recorded runs", () => {
    expect(
      isHighPriorityOutcome([
        { ...toReply, status: ExecutedRuleStatus.SKIPPED },
      ]),
    ).toBe(false);
    expect(isHighPriorityOutcome([{ ...toReply, existing: true }])).toBe(false);
  });
});

describe("decideNewMailNotification", () => {
  const decide = (
    mode: MailNotificationMode,
    results = [newsletter] as Parameters<
      typeof decideNewMailNotification
    >[0]["results"],
    msg = message(),
    notifySplits: NotifySplit[] = [billingSplit],
  ) =>
    decideNewMailNotification({
      mode,
      notifySplits,
      message: msg,
      results,
      now,
    });

  it("notifies about nothing when off", () => {
    expect(decide(MailNotificationMode.OFF, [toReply])).toBeNull();
  });

  it("notifies only about high-priority mail by default", () => {
    expect(decide(MailNotificationMode.HIGH_PRIORITY, [toReply])).toBe(
      "to_reply",
    );
    expect(decide(MailNotificationMode.HIGH_PRIORITY)).toBeNull();
    expect(decide(MailNotificationMode.HIGH_PRIORITY, [])).toBeNull();
  });

  it("notifies about every new email in All, keeping the To Reply kind", () => {
    expect(decide(MailNotificationMode.ALL, [])).toBe("new_mail");
    expect(decide(MailNotificationMode.ALL, [toReply])).toBe("to_reply");
    expect(
      decide(MailNotificationMode.ALL, [], message({ labelIds: ["SPAM"] })),
    ).toBeNull();
  });

  it("leaves out mail that is not in the inbox in All", () => {
    // A rule or filter archived it, or it skipped the inbox.
    expect(
      decide(MailNotificationMode.ALL, [], message({ labelIds: ["UNREAD"] })),
    ).toBeNull();
    expect(
      decide(
        MailNotificationMode.ALL,
        [],
        message({ labelIds: ["INBOX", "TRASH"] }),
      ),
    ).toBeNull();
  });

  it("notifies about mail in the chosen splits only", () => {
    const billing = message({ from: "Billing <pay@billing.example.com>" });
    expect(decide(MailNotificationMode.SPLITS, [], billing)).toBe("new_mail");
    expect(decide(MailNotificationMode.SPLITS, [], message())).toBeNull();
    // A split covers the inbox, so mail a rule archived does not notify.
    expect(
      decide(
        MailNotificationMode.SPLITS,
        [],
        message({
          from: "pay@billing.example.com",
          labelIds: ["UNREAD"],
        }),
      ),
    ).toBeNull();
    expect(decide(MailNotificationMode.SPLITS, [], billing, [])).toBeNull();
  });

  it("leaves out archived or junked mail in a Focused split", () => {
    const focusedSplit: NotifySplit = {
      matchAll: true,
      filters: [{ kind: "CATEGORY", value: "focused" }],
    };
    const focused = (labelIds: string[]) =>
      decide(
        MailNotificationMode.SPLITS,
        [],
        message({ labelIds, inboxSection: "focused" }),
        [focusedSplit],
      );
    expect(focused(["INBOX"])).toBe("new_mail");
    // A rule archived it; Outlook keeps its Focused rating.
    expect(focused(["UNREAD"])).toBeNull();
    expect(focused(["INBOX", "SPAM"])).toBeNull();
  });

  it("matches label splits against the message's labels", () => {
    const labelSplit: NotifySplit = {
      matchAll: true,
      filters: [{ kind: "LABEL", value: "Label_7" }],
    };
    expect(
      decide(
        MailNotificationMode.SPLITS,
        [],
        message({ labelIds: ["INBOX", "Label_7"] }),
        [labelSplit],
      ),
    ).toBe("new_mail");
  });
});

describe("effectiveNotificationMode", () => {
  it("keeps each channel's old behaviour until a mode is picked", () => {
    expect(effectiveNotificationMode(null, "push")).toBe("HIGH_PRIORITY");
    expect(effectiveNotificationMode(null, "desktop")).toBe("ALL");
    expect(effectiveNotificationMode(undefined, "desktop")).toBe("ALL");
  });

  it("applies a picked mode to every channel", () => {
    for (const mode of Object.values(MailNotificationMode)) {
      expect(effectiveNotificationMode(mode, "push")).toBe(mode);
      expect(effectiveNotificationMode(mode, "desktop")).toBe(mode);
    }
  });
});

describe("pushNotifiesWithoutRules", () => {
  it("is true for All and Split, which need no assistant", () => {
    expect(pushNotifiesWithoutRules(MailNotificationMode.ALL)).toBe(true);
    expect(pushNotifiesWithoutRules(MailNotificationMode.SPLITS)).toBe(true);
    expect(pushNotifiesWithoutRules(MailNotificationMode.HIGH_PRIORITY)).toBe(
      false,
    );
    expect(pushNotifiesWithoutRules(MailNotificationMode.OFF)).toBe(false);
    expect(pushNotifiesWithoutRules(null)).toBe(false);
  });
});
