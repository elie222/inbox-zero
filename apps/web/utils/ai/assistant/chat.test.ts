import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  buildCurrentTimeMessage,
  buildInboxSnapshotMessage,
  buildResolvedSystemPrompt,
  loadFreshRuleContext,
} from "@/utils/ai/assistant/chat";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

describe("buildResolvedSystemPrompt", () => {
  it("uses Outlook category wording instead of label wording", () => {
    const prompt = buildPrompt({ provider: "microsoft" });

    expect(prompt).toContain("category");
    expect(prompt).not.toMatch(/\blabels?\b/i);
  });

  it("adds a connect-calendar tip only when disconnection is confirmed", () => {
    const connectedPrompt = buildPrompt({
      calendarConnection: { state: "connected" },
    });
    const disconnectedPrompt = buildPrompt({
      calendarConnection: { state: "disconnected" },
    });
    const failedPrompt = buildPrompt({
      calendarConnection: { state: "failed", message: "Error: db down" },
    });

    for (const prompt of [connectedPrompt, disconnectedPrompt, failedPrompt]) {
      expect(prompt).toContain("calendar or inbox date-range tools");
    }
    expect(disconnectedPrompt).toContain(
      "you may tell them they can connect a calendar in settings",
    );
    expect(connectedPrompt).not.toContain("connect a calendar");
    expect(connectedPrompt).not.toContain(
      "Checking the calendar connection failed",
    );
    expect(failedPrompt).toContain(
      "Checking the calendar connection failed (Error: db down)",
    );
    expect(failedPrompt).toContain(
      "reconnect their calendar in settings or try again",
    );
    expect(failedPrompt).not.toContain(
      "you may tell them they can connect a calendar in settings",
    );
  });

  it("only asks for inline email card markup when the client can render it", () => {
    const cardPrompt = buildPrompt({ supportsInlineEmailCards: true });
    const plainPrompt = buildPrompt({ supportsInlineEmailCards: false });

    expect(cardPrompt).toContain("<email threadid");
    expect(cardPrompt).not.toContain("<emails>");
    expect(cardPrompt).toContain("<email-detail");

    expect(plainPrompt).not.toContain("<email threadid");
    expect(plainPrompt).not.toContain("<email-detail");
    expect(plainPrompt).toContain("numbered list");
  });

  it("never asks for inline email card markup on messaging surfaces", () => {
    const prompt = buildPrompt({
      responseSurface: "messaging",
      supportsInlineEmailCards: true,
    });

    expect(prompt).not.toContain("<email threadid");
    expect(prompt).not.toContain("<email-detail");
    expect(prompt).toBe(
      buildPrompt({
        responseSurface: "messaging",
        supportsInlineEmailCards: false,
      }),
    );
  });
});

describe("buildCurrentTimeMessage", () => {
  it("gives the start of today in the user's timezone, not UTC", () => {
    const message = buildCurrentTimeMessage({
      userTimezone: "Asia/Kolkata",
      currentTimestamp: "2026-11-21T08:46:57.301Z",
    });

    expect(message.content).toContain("2026-11-21T00:00:00+05:30");
    expect(message.content).toContain("1795199400");
  });

  it("falls back to UTC for an unrecognized timezone", () => {
    const message = buildCurrentTimeMessage({
      userTimezone: "Not/AZone",
      currentTimestamp: "2026-11-21T08:46:57.301Z",
    });

    expect(message.content).toContain("2026-11-21T00:00:00Z");
  });
});

describe("buildInboxSnapshotMessage", () => {
  it("frames the inbox snapshot as a starting point and not the live state", () => {
    const message = buildInboxSnapshotMessage({ total: 240, unread: 6 });

    expect(message).not.toBeNull();
    expect(message?.content).toContain("240");
    expect(message?.content).toContain("6");
    expect(message?.content).toMatch(/searchInbox/);
    expect(message?.content).toMatch(/stale|out of date|may have changed/i);
  });

  it("returns null when no inboxStats are available", () => {
    expect(buildInboxSnapshotMessage(null)).toBeNull();
    expect(buildInboxSnapshotMessage(undefined)).toBeNull();
  });
});

describe("loadFreshRuleContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mockRuleSnapshot({ rulesRevision }: { rulesRevision: number }) {
    prisma.emailAccount.findUnique.mockResolvedValue({
      about: "Prefers short replies",
      rulesRevision,
      rules: [
        {
          name: "Newsletters",
          instructions: "Newsletters and digests",
          updatedAt: new Date("2026-07-01T00:00:00.000Z"),
          from: null,
          to: null,
          subject: null,
          conditionalOperator: "AND",
          enabled: true,
          runOnThreads: true,
          actions: [],
        },
      ],
      messagingChannels: [],
    } as any);
  }

  it("returns null for a brand-new chat that has never seen rules", async () => {
    const result = await loadFreshRuleContext({
      emailAccountId: "account-1",
      chatLastSeenRulesRevision: null,
      chatHasHistory: false,
    });

    expect(result).toBeNull();
    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
  });

  it("hydrates read state without new rule state when the revision is unchanged", async () => {
    mockRuleSnapshot({ rulesRevision: 5 });

    const result = await loadFreshRuleContext({
      emailAccountId: "account-1",
      chatLastSeenRulesRevision: 5,
      chatHasHistory: true,
    });

    expect(result).not.toBeNull();
    expect(result?.hasNewRuleState).toBe(false);
    expect(result?.ruleReadState.rulesRevision).toBe(5);
    expect(result?.ruleReadState.ruleUpdatedAtByName.get("Newsletters")).toBe(
      "2026-07-01T00:00:00.000Z",
    );
  });

  it("marks new rule state when the revision advanced since the chat last saw it", async () => {
    mockRuleSnapshot({ rulesRevision: 6 });

    const result = await loadFreshRuleContext({
      emailAccountId: "account-1",
      chatLastSeenRulesRevision: 5,
      chatHasHistory: true,
    });

    expect(result?.hasNewRuleState).toBe(true);
    expect(result?.ruleReadState.rulesRevision).toBe(6);
  });

  it("marks new rule state for a chat with history that never saw a revision", async () => {
    mockRuleSnapshot({ rulesRevision: 0 });

    const result = await loadFreshRuleContext({
      emailAccountId: "account-1",
      chatLastSeenRulesRevision: null,
      chatHasHistory: true,
    });

    expect(result?.hasNewRuleState).toBe(true);
  });
});

function buildPrompt(
  overrides: Partial<Parameters<typeof buildResolvedSystemPrompt>[0]> = {},
) {
  return buildResolvedSystemPrompt({
    emailSendToolsEnabled: true,
    draftReplyActionsEnabled: true,
    webhookActionsEnabled: true,
    calendarConnection: { state: "connected" },
    provider: "google",
    responseSurface: "web",
    supportsInlineEmailCards: false,
    ...overrides,
  });
}
