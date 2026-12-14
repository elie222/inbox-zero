import { createUnsubscribeToken } from "@/utils/unsubscribe";
import { isDeepStrictEqual } from "node:util";
import { Prisma } from "@/generated/prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { sendActionRequiredEmail } from "@inboxzero/transactional-email";
import {
  addUserErrorMessageWithNotification,
  clearAccountDisconnectedErrorIfResolved,
  clearWatchErrorsIfResolved,
  ErrorType,
  getUserErrorMessages,
  mailboxFullErrorKey,
  watchLapsedErrorKey,
} from "@/utils/error-messages";
import { createTestLogger } from "@/__tests__/helpers";

vi.mock("@/utils/prisma");
vi.mock("@inboxzero/transactional-email", () => ({
  sendActionRequiredEmail: vi.fn(),
}));
vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_BYPASS_PREMIUM_CHECKS: false,
    NEXT_PUBLIC_BASE_URL: "https://example.com",
    RESEND_FROM_EMAIL: "support@example.com",
  },
}));
vi.mock("@/utils/unsubscribe", () => ({
  createUnsubscribeToken: vi.fn(),
}));

beforeEach(() => {
  prisma.user.updateMany.mockImplementation(async ({ data, where }) => {
    const current = await prisma.user.findUnique({
      where: { id: "user-1" },
      select: { errorMessages: true },
    });
    if (
      !isDeepStrictEqual(where?.errorMessages, {
        equals: current?.errorMessages ?? Prisma.AnyNull,
      })
    )
      return { count: 0 };
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: data.errorMessages,
    } as never);
    return { count: 1 };
  });
});

describe("getUserErrorMessages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.user.updateMany.mockResolvedValue({ count: 1 });
  });

  it("removes legacy trial AI limit errors from generic user errors", async () => {
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [ErrorType.TRIAL_AI_LIMIT_REACHED]: {
          message: "Trial limit reached",
          timestamp: "2026-05-08T18:01:24.429Z",
        },
      },
    } as any);

    const result = await getUserErrorMessages("user-1");

    expect(result).toBeNull();
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        errorMessages: {
          equals: expect.objectContaining({
            [ErrorType.TRIAL_AI_LIMIT_REACHED]: expect.any(Object),
          }),
        },
      },
      data: { errorMessages: {} },
    });
  });

  it("keeps unrelated errors when removing a legacy trial AI limit error", async () => {
    const apiKeyError = {
      message: "Invalid API key",
      timestamp: "2026-05-08T18:01:24.429Z",
    };

    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [ErrorType.TRIAL_AI_LIMIT_REACHED]: {
          message: "Trial limit reached",
          timestamp: "2026-05-08T18:01:24.429Z",
        },
        [ErrorType.INVALID_AI_MODEL]: apiKeyError,
      },
    } as any);

    const result = await getUserErrorMessages("user-1");

    expect(result).toEqual({ [ErrorType.INVALID_AI_MODEL]: apiKeyError });
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        errorMessages: {
          equals: expect.objectContaining({
            [ErrorType.TRIAL_AI_LIMIT_REACHED]: expect.any(Object),
          }),
        },
      },
      data: { errorMessages: { [ErrorType.INVALID_AI_MODEL]: apiKeyError } },
    });
  });

  it("returns durable user errors unchanged", async () => {
    const errorMessages = {
      [ErrorType.INVALID_AI_MODEL]: {
        message: "Invalid API key",
        timestamp: "2026-05-08T18:01:24.429Z",
      },
    };

    prisma.user.findUnique.mockResolvedValue({
      errorMessages,
    } as any);

    const result = await getUserErrorMessages("user-1");

    expect(result).toEqual(errorMessages);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("persists the matching account link on a legacy disconnect error", async () => {
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [ErrorType.ACCOUNT_DISCONNECTED]: {
          message:
            "Gmail is not enabled for user@example.com. Please enable Gmail for this account and reconnect it to resume automation.",
          timestamp: "2026-08-05T12:00:00.000Z",
        },
      },
    } as any);
    prisma.emailAccount.findMany.mockResolvedValue([
      { id: "email-account-1", email: "user@example.com" },
      { id: "email-account-2", email: "other@example.com" },
    ] as any);

    const result = await getUserErrorMessages("user-1");

    expect(result?.[ErrorType.ACCOUNT_DISCONNECTED]).toEqual(
      expect.objectContaining({
        actionUrl: "/email-account-1/permissions/consent",
        actionLabel: "Reconnect account",
      }),
    );
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        errorMessages: {
          equals: {
            [ErrorType.ACCOUNT_DISCONNECTED]: {
              message:
                "Gmail is not enabled for user@example.com. Please enable Gmail for this account and reconnect it to resume automation.",
              timestamp: "2026-08-05T12:00:00.000Z",
            },
          },
        },
      },
      data: {
        errorMessages: {
          [ErrorType.ACCOUNT_DISCONNECTED]: expect.objectContaining({
            actionUrl: "/email-account-1/permissions/consent",
            actionLabel: "Reconnect account",
          }),
        },
      },
    });
  });

  it("persists the accounts-page fallback when a legacy error has no unique account match", async () => {
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [ErrorType.ACCOUNT_DISCONNECTED]: {
          message: "An email account was disconnected.",
          timestamp: "2026-08-05T12:00:00.000Z",
        },
      },
    } as any);
    prisma.emailAccount.findMany.mockResolvedValue([
      { id: "email-account-1", email: "first@example.com" },
      { id: "email-account-2", email: "second@example.com" },
    ] as any);

    const result = await getUserErrorMessages("user-1");

    expect(result?.[ErrorType.ACCOUNT_DISCONNECTED]).toEqual(
      expect.objectContaining({
        actionUrl: "/accounts",
        actionLabel: "Manage accounts",
      }),
    );
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        errorMessages: {
          equals: {
            [ErrorType.ACCOUNT_DISCONNECTED]: {
              message: "An email account was disconnected.",
              timestamp: "2026-08-05T12:00:00.000Z",
            },
          },
        },
      },
      data: {
        errorMessages: {
          [ErrorType.ACCOUNT_DISCONNECTED]: expect.objectContaining({
            actionUrl: "/accounts",
            actionLabel: "Manage accounts",
          }),
        },
      },
    });
  });

  it("returns the latest errors when another writer wins the legacy migration race", async () => {
    const legacyError = {
      message: "Gmail is not enabled for user@example.com.",
      timestamp: "2026-08-05T12:00:00.000Z",
    };
    const concurrentError = {
      message: "Invalid model",
      timestamp: "2026-08-05T12:01:00.000Z",
    };
    prisma.user.findUnique
      .mockResolvedValueOnce({
        errorMessages: {
          [ErrorType.ACCOUNT_DISCONNECTED]: legacyError,
        },
      } as any)
      .mockResolvedValueOnce({
        errorMessages: {
          [ErrorType.ACCOUNT_DISCONNECTED]: legacyError,
          [ErrorType.INVALID_AI_MODEL]: concurrentError,
        },
      } as any);
    prisma.emailAccount.findMany.mockResolvedValue([
      { id: "email-account-1", email: "user@example.com" },
    ] as any);
    prisma.user.updateMany.mockResolvedValue({ count: 0 });

    const result = await getUserErrorMessages("user-1");

    expect(result).toEqual({
      [ErrorType.ACCOUNT_DISCONNECTED]: legacyError,
      [ErrorType.INVALID_AI_MODEL]: concurrentError,
    });
  });
});

describe("clearAccountDisconnectedErrorIfResolved", () => {
  const logger = createTestLogger();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the disconnect error while another account remains disconnected", async () => {
    const warning = { message: "Reconnect", timestamp: "now" };
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        "Account disconnected:one": warning,
        "Account disconnected:two": warning,
        [ErrorType.ACCOUNT_DISCONNECTED]: warning,
      },
    } as never);
    prisma.emailAccount.findMany.mockResolvedValue([
      {
        id: "two",
        email: "two@example.org",
        account: { disconnectedAt: new Date() },
      },
    ] as never);
    await clearAccountDisconnectedErrorIfResolved({ userId: "user-1", logger });
    expect(prisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          errorMessages: {
            "Account disconnected:two": warning,
            [ErrorType.ACCOUNT_DISCONNECTED]: warning,
          },
        },
      }),
    );
  });
  it("clears a recovered mailbox's legacy warning while another remains disconnected", async () => {
    const other = { message: "Reconnect two@example.org", timestamp: "now" };
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [ErrorType.ACCOUNT_DISCONNECTED]: {
          message: "Reconnect one@example.org",
          timestamp: "now",
        },
        "Account disconnected:two": other,
      },
    } as never);
    prisma.emailAccount.findMany.mockResolvedValue([
      {
        id: "one",
        email: "one@example.org",
        account: { disconnectedAt: null },
      },
      {
        id: "two",
        email: "two@example.org",
        account: { disconnectedAt: new Date() },
      },
    ] as never);
    await clearAccountDisconnectedErrorIfResolved({ userId: "user-1", logger });
    expect(prisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { errorMessages: { "Account disconnected:two": other } },
      }),
    );
  });
  it("clears the disconnect error when no accounts remain disconnected", async () => {
    prisma.emailAccount.findMany.mockResolvedValue([]);
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [ErrorType.ACCOUNT_DISCONNECTED]: {
          message: "Reconnect",
          timestamp: "2026-06-24T04:00:40.506Z",
        },
        [ErrorType.INVALID_AI_MODEL]: {
          message: "Invalid model",
          timestamp: "2026-06-24T04:00:40.506Z",
        },
      },
    } as any);

    await clearAccountDisconnectedErrorIfResolved({
      userId: "user-1",
      logger,
    });

    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "user-1" }),
      data: {
        errorMessages: {
          [ErrorType.INVALID_AI_MODEL]: {
            message: "Invalid model",
            timestamp: "2026-06-24T04:00:40.506Z",
          },
        },
      },
    });
  });
});

describe("clearWatchErrorsIfResolved", () => {
  const logger = createTestLogger();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("clears only the recovered account's watch errors, leaving other accounts' entries intact", async () => {
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [watchLapsedErrorKey("email-account-1")]: {
          message: "Automation stopped for account 1",
          timestamp: "2026-07-01T04:00:40.506Z",
          emailSentAt: "2026-07-01T04:00:40.506Z",
        },
        [mailboxFullErrorKey("email-account-1")]: {
          message: "Mailbox full for account 1",
          timestamp: "2026-07-01T04:00:40.506Z",
        },
        [watchLapsedErrorKey("email-account-2")]: {
          message: "Automation stopped for account 2",
          timestamp: "2026-07-01T04:00:40.506Z",
          emailSentAt: "2026-07-01T04:00:40.506Z",
        },
        [ErrorType.INVALID_AI_MODEL]: {
          message: "Invalid model",
          timestamp: "2026-06-24T04:00:40.506Z",
        },
      },
    } as any);

    await clearWatchErrorsIfResolved({
      userId: "user-1",
      emailAccountId: "email-account-1",
      logger,
    });

    expect(prisma.emailAccount.count).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "user-1" }),
      data: {
        errorMessages: {
          [watchLapsedErrorKey("email-account-2")]: {
            message: "Automation stopped for account 2",
            timestamp: "2026-07-01T04:00:40.506Z",
            emailSentAt: "2026-07-01T04:00:40.506Z",
          },
          [ErrorType.INVALID_AI_MODEL]: {
            message: "Invalid model",
            timestamp: "2026-06-24T04:00:40.506Z",
          },
        },
      },
    });
  });
});

describe("addUserErrorMessageWithNotification", () => {
  const logger = createTestLogger();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renews a slow worker's claim when no other worker has taken it", async () => {
    prisma.user.findUnique.mockResolvedValue({ errorMessages: {} } as never);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.mocked(createUnsubscribeToken).mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 11 * 60_000);
        return "token";
      });
      await addUserErrorMessageWithNotification({
        userId: "user-1",
        userEmail: "user@example.com",
        emailAccountId: "one",
        errorType: ErrorType.MAILBOX_FULL,
        errorMessage: "Mailbox full",
        logger,
      });
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("skips delivery if another worker takes over during token creation", async () => {
    prisma.user.findUnique.mockResolvedValue({ errorMessages: {} } as never);
    const input = {
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "one",
      errorType: ErrorType.MAILBOX_FULL,
      errorMessage: "Mailbox full",
      logger,
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.mocked(createUnsubscribeToken)
        .mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 11 * 60_000);
          await addUserErrorMessageWithNotification(input);
          return "stale-token";
        })
        .mockResolvedValueOnce("new-token");
      await addUserErrorMessageWithNotification(input);
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);
      expect(sendActionRequiredEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          emailProps: expect.objectContaining({
            unsubscribeToken: "new-token",
          }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it("sends the notification email on the first occurrence and records emailSentAt", async () => {
    prisma.user.findUnique.mockResolvedValue({ errorMessages: {} } as any);

    await addUserErrorMessageWithNotification({
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "email-account-1",
      errorType: ErrorType.EMAIL_WATCH_LAPSED,
      errorMessage: "Automation stopped",
      logger,
    });

    expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "user-1" }),
      data: {
        errorMessages: {
          [ErrorType.EMAIL_WATCH_LAPSED]: expect.objectContaining({
            message: "Automation stopped",
            emailSentAt: expect.any(String),
            actionUrl: "/email-account-1/permissions/consent",
            actionLabel: "Reconnect account",
          }),
        },
      },
    });
  });

  it("skips the write entirely once already notified with the same message", async () => {
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [ErrorType.EMAIL_WATCH_LAPSED]: {
          message: "Automation stopped",
          timestamp: "2026-07-01T04:00:40.506Z",
          emailSentAt: "2026-07-01T04:00:40.506Z",
          actionUrl: "/email-account-1/permissions/consent",
          actionLabel: "Reconnect account",
        },
      },
    } as any);

    await addUserErrorMessageWithNotification({
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "email-account-1",
      errorType: ErrorType.EMAIL_WATCH_LAPSED,
      errorMessage: "Automation stopped",
      logger,
    });

    expect(sendActionRequiredEmail).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("updates the stored message without re-sending when the message text changes", async () => {
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [ErrorType.EMAIL_WATCH_LAPSED]: {
          message: "Automation stopped",
          timestamp: "2026-07-01T04:00:40.506Z",
          emailSentAt: "2026-07-01T04:00:40.506Z",
        },
      },
    } as any);

    await addUserErrorMessageWithNotification({
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "email-account-1",
      errorType: ErrorType.EMAIL_WATCH_LAPSED,
      errorMessage: "Automation stopped again",
      logger,
    });

    expect(sendActionRequiredEmail).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "user-1" }),
      data: {
        errorMessages: {
          [ErrorType.EMAIL_WATCH_LAPSED]: expect.objectContaining({
            message: "Automation stopped again",
            emailSentAt: "2026-07-01T04:00:40.506Z",
          }),
        },
      },
    });
  });

  it("stores and dedupes per storageKey when accounts lapse independently", async () => {
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [watchLapsedErrorKey("email-account-1")]: {
          message: "Automation stopped for account 1",
          timestamp: "2026-07-01T04:00:40.506Z",
          emailSentAt: "2026-07-01T04:00:40.506Z",
        },
      },
    } as any);

    await addUserErrorMessageWithNotification({
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "email-account-2",
      errorType: ErrorType.EMAIL_WATCH_LAPSED,
      storageKey: watchLapsedErrorKey("email-account-2"),
      errorMessage: "Automation stopped for account 2",
      logger,
    });

    expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "user-1" }),
      data: {
        errorMessages: {
          [watchLapsedErrorKey("email-account-1")]: {
            message: "Automation stopped for account 1",
            timestamp: "2026-07-01T04:00:40.506Z",
            emailSentAt: "2026-07-01T04:00:40.506Z",
          },
          [watchLapsedErrorKey("email-account-2")]: expect.objectContaining({
            message: "Automation stopped for account 2",
            emailSentAt: expect.any(String),
          }),
        },
      },
    });
  });

  it.each([
    undefined,
    "/accounts",
    "/one/permissions/consent",
  ])("moves an already emailed legacy warning to its mailbox (action %s)", async (actionUrl) => {
    const emailSentAt = "2026-01-01T00:00:00Z";
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [ErrorType.ACCOUNT_DISCONNECTED]: {
          message: "Reconnect user@example.com.",
          timestamp: emailSentAt,
          emailSentAt,
          ...(actionUrl && { actionUrl, actionLabel: "Reconnect account" }),
        },
      },
    } as never);
    await addUserErrorMessageWithNotification({
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "one",
      errorType: ErrorType.ACCOUNT_DISCONNECTED,
      errorMessage: "Reconnect user@example.com.",
      logger,
    });
    expect(sendActionRequiredEmail).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        data: {
          errorMessages: {
            "Account disconnected:one": expect.objectContaining({
              emailSentAt,
              actionUrl: "/one/permissions/consent",
            }),
          },
        },
      }),
    );
  });
  it("does not inherit another mailbox's legacy notification", async () => {
    const legacy = {
      message: "Reconnect otheruser@example.com.",
      timestamp: "now",
      emailSentAt: "now",
    };
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: { [ErrorType.ACCOUNT_DISCONNECTED]: legacy },
    } as never);
    await addUserErrorMessageWithNotification({
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "one",
      errorType: ErrorType.ACCOUNT_DISCONNECTED,
      errorMessage: "Reconnect user@example.com.",
      logger,
    });
    expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);
    expect(prisma.user.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: {
          errorMessages: {
            [ErrorType.ACCOUNT_DISCONNECTED]: legacy,
            "Account disconnected:one": expect.objectContaining({
              emailSentAt: expect.any(String),
            }),
          },
        },
      }),
    );
  });
  it.each([
    "Account disconnected",
    "Account disconnected:one",
  ])("sends once for a new disconnect despite a stale %s warning", async (key) => {
    const input = {
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "one",
      errorType: ErrorType.ACCOUNT_DISCONNECTED,
      errorMessage: "Reconnect user@example.com.",
      disconnectedAt: new Date("2026-07-10T00:00:00Z"),
      logger,
    };
    prisma.user.findUnique.mockResolvedValue({
      errorMessages: {
        [key]: {
          message: input.errorMessage,
          actionUrl: "/one/permissions/consent",
          timestamp: "2026-07-01T00:00:00Z",
          emailSentAt: "2026-07-01T00:00:00Z",
        },
      },
    } as never);
    await addUserErrorMessageWithNotification(input);
    await addUserErrorMessageWithNotification(input);
    expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);
    expect(prisma.user.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: {
          errorMessages: {
            "Account disconnected:one": expect.objectContaining({
              emailSentAt: expect.any(String),
            }),
          },
        },
      }),
    );
  });
  it("records a reconnection email without sending another notice", async () => {
    prisma.user.findUnique.mockResolvedValue({ errorMessages: {} } as never);
    const input = {
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "one",
      errorType: ErrorType.ACCOUNT_DISCONNECTED,
      errorMessage: "Reconnect",
      logger,
    };
    await addUserErrorMessageWithNotification({
      ...input,
      alreadyNotified: true,
    });
    await addUserErrorMessageWithNotification(input);
    expect(sendActionRequiredEmail).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          errorMessages: {
            "Account disconnected:one": expect.objectContaining({
              emailSentAt: expect.any(String),
              actionUrl: "/one/permissions/consent",
            }),
          },
        },
      }),
    );
  });
  it("stores the account reconnect action in the banner and notification email", async () => {
    prisma.user.findUnique.mockResolvedValue({ errorMessages: {} } as any);

    await addUserErrorMessageWithNotification({
      userId: "user-1",
      userEmail: "user@example.com",
      emailAccountId: "email-account-1",
      errorType: ErrorType.ACCOUNT_DISCONNECTED,
      errorMessage: "Gmail is not enabled",
      logger,
    });

    expect(sendActionRequiredEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        emailProps: expect.objectContaining({
          actionUrl: "/email-account-1/permissions/consent",
          actionLabel: "Reconnect account",
        }),
      }),
    );
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "user-1" }),
      data: {
        errorMessages: {
          "Account disconnected:email-account-1": expect.objectContaining({
            actionUrl: "/email-account-1/permissions/consent",
            actionLabel: "Reconnect account",
          }),
        },
      },
    });
  });
});
