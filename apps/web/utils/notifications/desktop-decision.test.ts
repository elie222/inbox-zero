import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { getMockParsedMessage } from "@/__tests__/mocks/email-provider.mock";
import {
  ExecutedRuleStatus,
  MailNotificationMode,
  SystemType,
} from "@/generated/prisma/enums";
import {
  decideDesktopNotifications,
  MAX_FETCHED_MESSAGES,
} from "@/utils/notifications/desktop-decision";
import { getNotificationDecisionSettings } from "@/utils/notifications/notification-settings";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/notifications/notification-settings", () => ({
  getNotificationDecisionSettings: vi.fn(),
}));

const logger = createTestLogger();
const now = new Date("2026-12-17T10:00:00Z");
const provider = { getMessage: vi.fn() };

function settings(
  mode: MailNotificationMode | null,
  notifySplits: Awaited<
    ReturnType<typeof getNotificationDecisionSettings>
  >["notifySplits"] = [],
) {
  vi.mocked(getNotificationDecisionSettings).mockResolvedValue({
    mode,
    notifySplits,
  });
}

function decide(messageIds = ["m1", "m2"]) {
  return decideDesktopNotifications({
    emailAccountId: "acc-1",
    messageIds,
    provider,
    logger,
    now,
  });
}

describe("decideDesktopNotifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.executedRule.findMany.mockResolvedValue([]);
    prisma.rule.count.mockResolvedValue(0);
  });

  it("shows everything in All and nothing when off, without reading mail", async () => {
    settings(MailNotificationMode.ALL);
    await expect(decide()).resolves.toEqual({
      mode: "ALL",
      notify: ["m1", "m2"],
      pending: [],
      undecided: [],
    });
    settings(MailNotificationMode.OFF);
    await expect(decide()).resolves.toEqual({
      mode: "OFF",
      notify: [],
      pending: [],
      undecided: [],
    });
    expect(provider.getMessage).not.toHaveBeenCalled();
  });

  it("shows To Reply mail and waits on mail the rules have not seen", async () => {
    settings(MailNotificationMode.HIGH_PRIORITY);
    prisma.rule.count.mockResolvedValue(2);
    prisma.executedRule.findMany.mockResolvedValue([
      {
        messageId: "m1",
        status: ExecutedRuleStatus.APPLIED,
        rule: { systemType: SystemType.TO_REPLY },
        actionItems: [],
      },
    ] as never);
    await expect(decide()).resolves.toEqual({
      mode: "HIGH_PRIORITY",
      notify: ["m1"],
      pending: ["m2"],
      undecided: [],
    });
  });

  it("does not wait when the account has no rules to run", async () => {
    settings(MailNotificationMode.HIGH_PRIORITY);
    await expect(decide()).resolves.toMatchObject({ notify: [], pending: [] });
  });

  it("reads each message to match it against the chosen splits", async () => {
    settings(MailNotificationMode.SPLITS, [
      { matchAll: true, filters: [{ kind: "SUBJECT", value: "invoice" }] },
    ]);
    provider.getMessage.mockImplementation(async (id: string) =>
      getMockParsedMessage({
        id,
        labelIds: ["INBOX"],
        headers: {
          from: "a@example.com",
          to: "me@example.com",
          subject: id === "m2" ? "Your invoice" : "Lunch",
          date: now.toISOString(),
        },
      }),
    );
    await expect(decide()).resolves.toEqual({
      mode: "SPLITS",
      notify: ["m2"],
      pending: [],
      undecided: [],
    });
  });

  it("keeps showing all new mail when the account never picked a mode", async () => {
    settings(null);
    await expect(decide()).resolves.toEqual({
      mode: "ALL",
      notify: ["m1", "m2"],
      pending: [],
      undecided: [],
    });
  });

  it("hands back the ids past the ones it read, to be asked about again", async () => {
    settings(MailNotificationMode.SPLITS, [
      { matchAll: true, filters: [{ kind: "UNREAD", value: null }] },
    ]);
    provider.getMessage.mockImplementation(async (id: string) =>
      getMockParsedMessage({ id, labelIds: ["INBOX", "UNREAD"] }),
    );
    const ids = Array.from(
      { length: MAX_FETCHED_MESSAGES + 5 },
      (_, index) => `m${index}`,
    );
    const result = await decide(ids);
    expect(result.notify).toEqual(ids.slice(0, MAX_FETCHED_MESSAGES));
    expect(result.undecided).toEqual(ids.slice(MAX_FETCHED_MESSAGES));
    expect(provider.getMessage).toHaveBeenCalledTimes(MAX_FETCHED_MESSAGES);
  });

  it("leaves out a message the provider cannot read", async () => {
    settings(MailNotificationMode.SPLITS, [
      { matchAll: true, filters: [{ kind: "UNREAD", value: null }] },
    ]);
    provider.getMessage.mockRejectedValue(new Error("gone"));
    await expect(decide(["m1"])).resolves.toMatchObject({ notify: [] });
  });
});
