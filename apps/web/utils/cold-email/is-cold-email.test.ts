import { describe, it, expect, vi, beforeEach } from "vitest";
import { checkColdEmailGuards, isColdEmail } from "./is-cold-email";
import {
  createTestLogger,
  getEmail,
  getEmailAccount,
} from "@/__tests__/helpers";
import type { EmailForLLM } from "@/utils/types";
import { GroupItemSource, GroupItemType } from "@/generated/prisma/enums";
import { env } from "@/env";
import prisma from "@/utils/__mocks__/prisma";
import { hasUserSentEmail } from "@/utils/cold-email/has-user-sent-email";
import { extractEmailAddress } from "@/utils/email";
import { createGenerateObject } from "@/utils/llms";
import { decideColdEmail } from "@/utils/decision-model/cold-email";
import { runDecisionModelOrFallback } from "@/utils/decision-model/decision-model";

vi.mock("@/utils/cold-email/has-user-sent-email", () => ({
  hasUserSentEmail: vi.fn(),
}));

const logger = createTestLogger();

vi.mock("@/utils/prisma");

vi.mock("@/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/env")>();
  return {
    ...actual,
    env: { ...actual.env },
  };
});

vi.mock("./cold-email-rule", () => ({
  getColdEmailRule: vi.fn(),
}));

vi.mock("@/utils/email", async () => {
  const actual =
    await vi.importActual<typeof import("@/utils/email")>("@/utils/email");
  return {
    ...actual,
  };
});

vi.mock("@/utils/llms", () => ({
  createGenerateObject: vi.fn(() => vi.fn()),
}));

vi.mock("@/utils/decision-model/decision-model", () => ({
  runDecisionModelOrFallback: vi.fn(
    ({ decide }: { decide: (config: unknown) => unknown }) => decide({}),
  ),
}));

vi.mock("@/utils/decision-model/cold-email", () => ({
  decideColdEmail: vi.fn(),
}));

vi.mock("@/utils/llms/model", () => ({
  getModel: vi.fn(() => ({})),
}));

const mockProvider = {
  hasPreviousCommunicationsWithSenderOrDomain: vi.fn().mockResolvedValue(false),
};

describe("isColdEmail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.groupItem.findMany.mockResolvedValue([]);
    vi.mocked(hasUserSentEmail).mockResolvedValue(false);
    mockProvider.hasPreviousCommunicationsWithSenderOrDomain.mockResolvedValue(
      false,
    );
    env.WHITELIST_FROM = "welcome@service.example OR service.example";
    env.DECISION_MODEL_COLD_EMAIL_ENABLED = false;
  });

  it("should recognize a known cold email sender even when from field format differs", async () => {
    const emailAccount = getEmailAccount({ id: "test-account-id" });
    const normalizedEmail = "cold.sender@example.com";
    const groupId = "test-group-id";

    // Repeated unanswered outreach does not establish a relationship.
    mockProvider.hasPreviousCommunicationsWithSenderOrDomain.mockResolvedValue(
      true,
    );

    // Mock groupItem lookup
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue({
      id: "group-item-id",
      type: GroupItemType.FROM,
      value: normalizedEmail,
      exclude: false,
      group: { id: groupId, name: "Cold Email" },
    } as any);

    const email: EmailForLLM = {
      id: "msg2",
      from: `"Cold Sender" <${normalizedEmail}>`,
      to: emailAccount.email,
      subject: "Another cold email",
      content: "This is another cold email",
      date: new Date(),
    };

    const result = await isColdEmail({
      logger,
      email,
      emailAccount,
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId },
    });

    expect(result.isColdEmail).toBe(true);
    expect(result.reason).toBe("ai-already-labeled");
    expect(hasUserSentEmail).toHaveBeenCalledWith({
      provider: mockProvider,
      emailAccountId: emailAccount.id,
      sender: normalizedEmail,
    });
    expect(
      mockProvider.hasPreviousCommunicationsWithSenderOrDomain,
    ).not.toHaveBeenCalled();
    expect(result.patternMatch).toEqual({
      group: { id: groupId, name: "Cold Email" },
      groupItem: {
        id: "group-item-id",
        type: GroupItemType.FROM,
        value: normalizedEmail,
        exclude: false,
      },
    });

    // Verify that findFirst was called with the normalized email address
    expect(prisma.groupItem.findFirst).toHaveBeenCalledWith({
      where: {
        groupId,
        type: GroupItemType.FROM,
        value: { equals: normalizedEmail, mode: "insensitive" },
      },
      orderBy: { exclude: "desc" },
      select: expect.objectContaining({
        id: true,
        type: true,
        value: true,
        exclude: true,
        group: { select: { id: true, name: true } },
      }),
    });
  });

  it.each([
    "sent",
    "unavailable",
  ])("does not block a learned cold sender when sent correspondence is %s", async (state) => {
    prisma.groupItem.findFirst.mockResolvedValue({
      id: "old-pattern",
      type: GroupItemType.FROM,
      value: "contact@outside.example",
      exclude: false,
      group: { id: "group-id", name: "Cold Email" },
    } as never);
    if (state === "sent") {
      vi.mocked(hasUserSentEmail).mockResolvedValue(true);
    } else {
      vi.mocked(hasUserSentEmail).mockRejectedValue(
        new Error("Provider unavailable"),
      );
    }

    const result = await isColdEmail({
      logger,
      email: getEmail({ from: "contact@outside.example", date: new Date() }),
      emailAccount: getEmailAccount(),
      provider: mockProvider as never,
      coldEmailRule: { instructions: null, groupId: "group-id" },
    });

    expect(result).toMatchObject({
      isColdEmail: false,
      reason: "hasPreviousEmail",
    });
    expect(createGenerateObject).not.toHaveBeenCalled();
  });

  it.each([
    ["Alex <alex@vendor.example>", true],
    ["sales@VENDOR.example", true],
    ["alex@notvendor.example", false],
    ["alex@vendor.example.org", false],
  ] as const)("checks sender exclusions for %s before classification", async (from, excluded) => {
    prisma.groupItem.findFirst.mockResolvedValue(null);
    prisma.groupItem.findMany.mockResolvedValue([
      { type: GroupItemType.FROM, value: "@vendor.example", exclude: true },
    ] as never);
    const generate = vi.fn().mockResolvedValue({
      object: { coldEmail: true, reason: "pitch" },
    });
    vi.mocked(createGenerateObject).mockReturnValue(generate as never);

    const result = await isColdEmail({
      logger,
      email: getEmail({ from, date: new Date() }),
      emailAccount: getEmailAccount({ email: "owner@buyer.example" }),
      provider: mockProvider as never,
      coldEmailRule: { groupId: "cold", instructions: "Cold Email" },
    });

    expect(result).toEqual(
      excluded
        ? { isColdEmail: false, reason: "excluded" }
        : { isColdEmail: true, reason: "ai", aiReason: "pitch" },
    );
    expect(generate).toHaveBeenCalledTimes(excluded ? 0 : 1);
    if (!excluded) return;
    expect(prisma.groupItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          groupId: "cold",
          type: GroupItemType.FROM,
          exclude: true,
          value: { equals: "@vendor.example", mode: "insensitive" },
        },
      }),
    );
  });

  it.each([
    [GroupItemSource.USER, true],
    [GroupItemSource.AI, false],
  ] as const)("resolves a newer %s sender match against a user domain exclusion", async (source, cold) => {
    const from = "alex@vendor.example";
    prisma.groupItem.findFirst.mockResolvedValue({
      id: "sender",
      type: GroupItemType.FROM,
      value: from,
      exclude: false,
      group: { id: "cold", name: "Cold Email" },
      source,
      updatedAt: new Date("2025-02-01"),
    } as never);
    prisma.groupItem.findMany.mockResolvedValue([
      {
        type: GroupItemType.FROM,
        value: "@vendor.example",
        exclude: true,
        source: GroupItemSource.USER,
        updatedAt: new Date("2025-01-01"),
      },
    ] as never);

    const result = await checkColdEmailGuards({
      logger,
      email: getEmail({ from, date: new Date() }),
      emailAccount: getEmailAccount({ email: "owner@buyer.example" }),
      provider: mockProvider as never,
      coldEmailRule: { groupId: "cold", instructions: "Cold Email" },
    });

    expect(result).toMatchObject({
      isColdEmail: cold,
      reason: cold ? "ai-already-labeled" : "excluded",
    });
  });

  it("should return excluded when sender is explicitly excluded from cold email blocker", async () => {
    const emailAccount = getEmailAccount({ id: "test-account-id" });
    const normalizedEmail = "excluded.sender@example.com";
    const groupId = "test-group-id";

    // Mock groupItem lookup with exclude: true
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue({
      id: "group-item-id",
      type: GroupItemType.FROM,
      value: normalizedEmail,
      exclude: true,
      group: { id: groupId, name: "Cold Email" },
    } as any);

    const email: EmailForLLM = {
      id: "msg-excluded",
      from: `"Excluded Sender" <${normalizedEmail}>`,
      to: emailAccount.email,
      subject: "Not a cold email",
      content: "This sender was explicitly excluded",
      date: new Date(),
    };

    const result = await isColdEmail({
      logger,
      email,
      emailAccount,
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId },
    });

    expect(result.isColdEmail).toBe(false);
    expect(result.reason).toBe("excluded");
    expect(prisma.groupItem.findMany).not.toHaveBeenCalled();

    expect(prisma.groupItem.findFirst).toHaveBeenCalledWith({
      where: {
        groupId,
        type: GroupItemType.FROM,
        value: { equals: normalizedEmail, mode: "insensitive" },
      },
      orderBy: { exclude: "desc" },
      select: expect.objectContaining({
        id: true,
        type: true,
        value: true,
        exclude: true,
        group: { select: { id: true, name: true } },
      }),
    });
  });

  // Guarded here rather than only at the actions, so a colleague is never labelled
  // or archived either.
  it("honours an exclusion for a sender whose address has capital letters", async () => {
    const emailAccount = getEmailAccount({ id: "test-account-id" });
    const groupId = "test-group-id";
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue({
      id: "group-item-id",
      type: GroupItemType.FROM,
      value: "jane.doe@acme.io",
      exclude: true,
      group: { id: groupId, name: "Cold Email" },
    } as any);

    const result = await isColdEmail({
      logger,
      email: {
        id: "msg-mixed-case",
        from: '"Jane Doe" <Jane.Doe@Acme.io>',
        to: emailAccount.email,
        subject: "Following up",
        content: "Checking in",
        date: new Date(),
      },
      emailAccount,
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId },
    });

    expect(result).toMatchObject({ isColdEmail: false, reason: "excluded" });
    expect(prisma.groupItem.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          value: { equals: "Jane.Doe@Acme.io", mode: "insensitive" },
        }),
      }),
    );
    expect(
      mockProvider.hasPreviousCommunicationsWithSenderOrDomain,
    ).not.toHaveBeenCalled();
  });

  it("should not classify a colleague as cold", async () => {
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue(null);

    const result = await isColdEmail({
      logger,
      email: {
        id: "msg-internal",
        from: "ceo@company.com",
        to: "user@company.com",
        subject: "Quick favour",
        content: "Can you take a look at this?",
        date: new Date(),
      },
      emailAccount: getEmailAccount({
        id: "test-account-id",
        email: "user@company.com",
      }),
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId: "group-id" },
    });

    expect(result.isColdEmail).toBe(false);
    expect(
      mockProvider.hasPreviousCommunicationsWithSenderOrDomain,
    ).not.toHaveBeenCalled();
  });

  it("should not classify a colleague as cold when a learned pattern exists", async () => {
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue({
      id: "group-item-id",
      type: GroupItemType.FROM,
      value: "ceo@company.com",
      exclude: false,
      group: { id: "group-id", name: "Cold Email" },
    } as any);

    const result = await isColdEmail({
      logger,
      email: {
        id: "msg-internal",
        from: "ceo@company.com",
        to: "user@company.com",
        subject: "Quick favour",
        content: "Can you take a look at this?",
        date: new Date(),
      },
      emailAccount: getEmailAccount({
        id: "test-account-id",
        email: "user@company.com",
      }),
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId: "group-id" },
    });

    expect(result.isColdEmail).toBe(false);
  });

  it("should not classify the application notification sender as cold", async () => {
    const result = await isColdEmail({
      logger,
      email: {
        id: "msg-application-notification",
        from: env.RESEND_FROM_EMAIL,
        to: "user@customer.test",
        subject: "Product update",
        content: "Here is the latest product update.",
        date: new Date(),
      },
      emailAccount: getEmailAccount({
        id: "test-account-id",
        email: "user@customer.test",
      }),
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId: "group-id" },
    });

    expect(result.isColdEmail).toBe(false);
    expect(result.reason).toBe("applicationSender");
    expect(prisma.groupItem.findFirst).not.toHaveBeenCalled();
    expect(
      mockProvider.hasPreviousCommunicationsWithSenderOrDomain,
    ).not.toHaveBeenCalled();
    expect(createGenerateObject).not.toHaveBeenCalled();
  });

  it.each([
    "welcome@service.example",
    '"Service team" <WELCOME@SERVICE.EXAMPLE>',
    "updates@another.example",
  ])("should exempt the whitelisted sender %s even with a learned cold pattern", async (from) => {
    env.WHITELIST_FROM =
      "welcome@service.example OR service.example OR updates@another.example";
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue({
      id: "group-item-id",
      type: GroupItemType.FROM,
      value: "welcome@service.example",
      exclude: false,
      group: { id: "group-id", name: "Cold Email" },
    } as any);

    const result = await isColdEmail({
      logger,
      email: {
        id: "msg-onboarding",
        from,
        to: "user@customer.test",
        subject: "Finish setting up your account",
        content: "Your workspace is ready to configure.",
        date: new Date(),
      },
      emailAccount: getEmailAccount({ email: "user@customer.test" }),
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId: "group-id" },
    });

    expect(result).toEqual({ isColdEmail: false, reason: "applicationSender" });
    expect(prisma.groupItem.findFirst).not.toHaveBeenCalled();
    expect(
      mockProvider.hasPreviousCommunicationsWithSenderOrDomain,
    ).not.toHaveBeenCalled();
    expect(createGenerateObject).not.toHaveBeenCalled();
  });

  it.each([
    {
      from: "other@service.example",
      whitelist: "welcome@service.example OR service.example",
    },
    {
      from: "welcome@service.example.attacker.test",
      whitelist: "welcome@service.example",
    },
    {
      from: '"welcome@service.example" <sender@attacker.test>',
      whitelist: "welcome@service.example",
    },
    { from: "invalid sender", whitelist: "invalid whitelist" },
    { from: "invalid sender", whitelist: "service.example" },
    { from: "welcome@service.example", whitelist: undefined },
  ])("should not exempt $from with whitelist $whitelist", async ({
    from,
    whitelist,
  }) => {
    env.WHITELIST_FROM = whitelist;
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue({
      id: "group-item-id",
      type: GroupItemType.FROM,
      value: extractEmailAddress(from),
      exclude: false,
      group: { id: "group-id", name: "Cold Email" },
    } as any);

    const result = await isColdEmail({
      logger,
      email: {
        id: "msg-untrusted",
        from,
        to: "user@customer.test",
        subject: "Hello",
        content: "Can we schedule a sales call?",
        date: new Date(),
      },
      emailAccount: getEmailAccount({ email: "user@customer.test" }),
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId: "group-id" },
    });

    expect(result.isColdEmail).toBe(!!extractEmailAddress(from));
    expect(result.reason).toBe(
      extractEmailAddress(from) ? "ai-already-labeled" : "hasPreviousEmail",
    );
  });

  // Blocking a sender we could not verify is worse than missing a cold email.
  it("should not classify as cold when prior contact cannot be checked", async () => {
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue(null);

    const result = await isColdEmail({
      logger,
      email: {
        id: "msg-no-date",
        from: "unknown@example.com",
        to: "user@test.com",
        subject: "Hello",
        content: "Hello",
        date: undefined as never,
      },
      emailAccount: getEmailAccount({ id: "test-account-id" }),
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId: "group-id" },
    });

    expect(result.isColdEmail).toBe(false);
    expect(result.reason).toBe("hasPreviousEmail");
  });

  it("should handle various email formats consistently", async () => {
    const emailAccount = getEmailAccount({ id: "test-account-id" });
    const normalizedEmail = "sender@example.com";
    const groupId = "test-group-id";

    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue({
      id: "group-item-id",
      exclude: false,
    } as any);

    const emailFormats = [
      normalizedEmail,
      `<${normalizedEmail}>`,
      `"Display Name" <${normalizedEmail}>`,
      `Display Name <${normalizedEmail}>`,
      `  ${normalizedEmail}  `,
    ];

    for (const fromFormat of emailFormats) {
      vi.clearAllMocks();
      vi.mocked(prisma.groupItem.findFirst).mockResolvedValue({
        id: "group-item-id",
        type: GroupItemType.FROM,
        value: normalizedEmail,
        exclude: false,
        group: { id: groupId, name: "Cold Email" },
      } as any);

      const email: EmailForLLM = {
        id: "msg-test",
        from: fromFormat,
        to: emailAccount.email,
        subject: "Test",
        content: "Test content",
        date: new Date(),
      };

      const result = await isColdEmail({
        logger,
        email,
        emailAccount,
        provider: mockProvider as never,
        coldEmailRule: { instructions: "test instructions", groupId },
      });

      expect(result.isColdEmail).toBe(true);
      expect(result.reason).toBe("ai-already-labeled");

      const expectedNormalized =
        extractEmailAddress(fromFormat) || fromFormat.trim();
      expect(prisma.groupItem.findFirst).toHaveBeenCalledWith({
        where: {
          groupId,
          type: GroupItemType.FROM,
          value: { equals: expectedNormalized, mode: "insensitive" },
        },
        orderBy: { exclude: "desc" },
        select: expect.objectContaining({
          id: true,
          type: true,
          value: true,
          exclude: true,
          group: { select: { id: true, name: true } },
        }),
      });
    }
  });

  it("checkColdEmailGuards returns null when every guard passes", async () => {
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue(null);

    const result = await checkColdEmailGuards({
      logger,
      email: {
        id: "msg-undecided",
        from: "unknown@example.com",
        to: "user@test.com",
        subject: "Hello",
        content: "Hello",
        date: new Date(),
      },
      emailAccount: getEmailAccount({ id: "test-account-id" }),
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId: "group-id" },
    });

    expect(result).toBeNull();
    expect(createGenerateObject).not.toHaveBeenCalled();
  });

  it("isColdEmail runs the AI check when the guards are undecided", async () => {
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue(null);
    const generateObject = vi
      .fn()
      .mockResolvedValue({ object: { coldEmail: true, reason: "pitch" } });
    vi.mocked(createGenerateObject).mockReturnValue(generateObject as never);

    const result = await isColdEmail({
      logger,
      email: {
        id: "msg-ai",
        from: "unknown@example.com",
        to: "user@test.com",
        subject: "Hello",
        content: "Hello",
        date: new Date(),
      },
      emailAccount: getEmailAccount({ id: "test-account-id" }),
      provider: mockProvider as never,
      coldEmailRule: { instructions: "test instructions", groupId: "group-id" },
    });

    expect(createGenerateObject).toHaveBeenCalledTimes(1);
    expect(generateObject).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      isColdEmail: true,
      reason: "ai",
      aiReason: "pitch",
    });
  });

  it("leaves cold email to the LLM unless the decision model is enabled for it", async () => {
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue(null);
    vi.mocked(createGenerateObject).mockReturnValue(
      vi.fn().mockResolvedValue({
        object: { coldEmail: false, reason: "not cold" },
      }) as never,
    );

    await isColdEmail(getUndecidedInput());

    expect(runDecisionModelOrFallback).not.toHaveBeenCalled();
    expect(createGenerateObject).toHaveBeenCalledTimes(1);
  });

  it("asks the decision model when it is enabled for cold email", async () => {
    env.DECISION_MODEL_COLD_EMAIL_ENABLED = true;
    vi.mocked(prisma.groupItem.findFirst).mockResolvedValue(null);
    vi.mocked(decideColdEmail).mockResolvedValue({
      coldEmail: true,
      reason: "Decision model cold-email probability: 0.90",
    });

    const result = await isColdEmail(getUndecidedInput());

    expect(decideColdEmail).toHaveBeenCalledTimes(1);
    expect(createGenerateObject).not.toHaveBeenCalled();
    expect(result).toEqual({
      isColdEmail: true,
      reason: "ai",
      aiReason: "Decision model cold-email probability: 0.90",
    });
  });
});

function getUndecidedInput() {
  return {
    logger,
    email: {
      id: "msg-ai",
      from: "unknown@example.com",
      to: "user@test.com",
      subject: "Hello",
      content: "Hello",
      date: new Date(),
    },
    emailAccount: getEmailAccount({ id: "test-account-id" }),
    provider: mockProvider as never,
    coldEmailRule: { instructions: "test instructions", groupId: "group-id" },
  };
}
