import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import {
  processAccountFollowUps,
  processAllFollowUpReminders,
} from "./process";
import {
  ActionType,
  MessagingProvider,
  ThreadTrackerType,
} from "@/generated/prisma/enums";
import { createTestLogger } from "@/__tests__/helpers";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import type { EmailProvider, EmailLabel } from "@/utils/email/types";

const { envMock } = vi.hoisted(() => ({
  envMock: {
    NEXT_PUBLIC_AUTO_DRAFT_DISABLED: false,
  },
}));

vi.mock("@/utils/prisma", () => ({
  default: {
    emailAccount: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    threadTracker: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "tracker-1" }),
      update: vi.fn().mockResolvedValue({ id: "tracker-1" }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    messagingChannel: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    mutedThread: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    rule: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));

vi.mock("@/utils/follow-up/labels", () => ({
  getOrCreateFollowUpLabel: vi
    .fn()
    .mockResolvedValue({ id: "follow-up-label", name: "Follow Up" }),
  applyFollowUpLabel: vi.fn(),
}));

vi.mock("@/utils/follow-up/generate-draft", () => ({
  generateFollowUpDraft: vi.fn(),
}));

vi.mock("@/utils/follow-up/send-follow-up-notification", () => ({
  getFollowUpNotificationChannels: vi.fn().mockResolvedValue([]),
  sendFollowUpNotification: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/utils/reply-tracker/label-helpers", () => ({
  getLabelsFromDb: vi.fn().mockResolvedValue({
    AWAITING_REPLY: { labelId: "awaiting-label" },
    TO_REPLY: null,
  }),
}));

vi.mock("@/utils/rule/consts", () => ({
  getRuleLabel: vi.fn().mockReturnValue("Awaiting Reply"),
}));

vi.mock("@/utils/error", () => ({
  captureException: vi.fn(),
}));

vi.mock("@/env", () => ({
  env: envMock,
}));

vi.mock("@/utils/email/rate-limit-mode-error", () => ({
  isProviderRateLimitModeError: vi.fn().mockReturnValue(false),
  toRateLimitProvider: vi.fn((provider: string | null | undefined) => {
    if (provider === "google" || provider === "microsoft") return provider;
    return null;
  }),
}));

vi.mock("@/utils/email/rate-limit", () => ({
  getProviderRateLimitDelayMs: vi.fn((options: { error: unknown }) => {
    const err = options.error as Record<string, unknown>;
    const cause = err.cause as Record<string, unknown> | undefined;
    const status = (cause?.status as number) ?? (err.status as number);
    return status === 429 ? 60_000 : null;
  }),
  withRateLimitRecording: vi.fn(async (_context, operation) => operation()),
}));

import prisma from "@/utils/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { generateFollowUpDraft } from "@/utils/follow-up/generate-draft";
import { applyFollowUpLabel } from "@/utils/follow-up/labels";
import {
  getFollowUpNotificationChannels,
  sendFollowUpNotification,
} from "@/utils/follow-up/send-follow-up-notification";
import { getLabelsFromDb } from "@/utils/reply-tracker/label-helpers";

const logger = createTestLogger();

const OLD_DATE = "1700000000000"; // Nov 2023 - well past any threshold
const RECENT_DATE = String(Date.now()); // Now - within threshold
const MINUTE_MS = 60_000;

afterEach(() => {
  vi.useRealTimers();
});

function createMockAccount(
  overrides?: Partial<
    EmailAccountWithAI & {
      followUpAwaitingReplyDays: number | null;
      followUpNeedsReplyDays: number | null;
      followUpAutoDraftEnabled: boolean;
    }
  >,
) {
  return {
    id: "account-1",
    email: "user@example.com",
    userId: "user-1",
    about: null,
    timezone: "UTC",
    multiRuleSelectionEnabled: false,
    calendarBookingLink: null,
    followUpAwaitingReplyDays: 3,
    followUpNeedsReplyDays: null,
    followUpAutoDraftEnabled: true,
    user: { aiProvider: null, aiModel: null, aiApiKey: null },
    account: { provider: "microsoft" },
    ...overrides,
  } as any;
}

function createMockProvider(
  overrides?: Partial<Record<string, unknown>>,
): EmailProvider {
  const provider = {
    getLabels: vi
      .fn()
      .mockResolvedValue([
        { id: "awaiting-label", name: "Awaiting Reply" },
      ] as EmailLabel[]),
    getThreadsWithLabel: vi.fn().mockResolvedValue([]),
    getLatestMessageInThread: vi.fn(),
    labelMessage: vi.fn(),
    ...overrides,
  } as any;

  if (!provider.getThreadsWithQuery) {
    provider.getThreadsWithQuery = vi.fn(
      async ({
        query,
        maxResults,
      }: Parameters<EmailProvider["getThreadsWithQuery"]>[0]) => ({
        threads: await provider.getThreadsWithLabel({
          labelId: query?.labelId,
          maxResults,
        }),
      }),
    );
  }

  if (!provider.getMessage) {
    provider.getMessage = vi.fn(async (messageId: string) =>
      mockMessage(messageId, OLD_DATE),
    );
  }

  if (!provider.getLatestMessageFromThreadSnapshot) {
    provider.getLatestMessageFromThreadSnapshot = vi.fn(
      async (thread: { id: string }) =>
        provider.getLatestMessageInThread(thread.id),
    );
  }

  return provider as EmailProvider;
}

function mockMessage(id: string, internalDate: string) {
  const numericInternalDate = Number(internalDate);
  const messageDate = /^\d+$/.test(internalDate)
    ? new Date(numericInternalDate).toISOString()
    : new Date(internalDate).toISOString();

  return {
    id,
    threadId: `thread-${id}`,
    labelIds: [],
    snippet: "",
    historyId: "1",
    internalDate,
    subject: "Test",
    date: messageDate,
    headers: {
      from: "sender@example.com",
      to: "user@example.com",
      subject: "Test",
      date: messageDate,
    },
    textPlain: "",
    textHtml: "",
    inline: [],
  };
}

function mockAwaitingMessage(id: string, internalDate: string) {
  return {
    ...mockMessage(id, internalDate),
    headers: {
      from: "user@example.com",
      to: "sender@example.com",
      subject: "Test",
      date: /^\d+$/.test(internalDate)
        ? new Date(Number(internalDate)).toISOString()
        : new Date(internalDate).toISOString(),
    },
  };
}

describe("processAccountFollowUps - dedup logic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = false;
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([]);
    vi.mocked(prisma.rule.findUnique).mockResolvedValue({
      enabled: true,
      actions: [{ type: ActionType.DRAFT_EMAIL }],
    } as any);
  });

  it("skips threads with existing unresolved tracker that has followUpAppliedAt", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-1", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockMessage("msg-1", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    // Existing tracker with followUpAppliedAt set
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([
      { threadId: "thread-1", messageId: "msg-1" } as any,
    ]);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("skips threads with existing unresolved tracker that has followUpDraftId", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-2", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockMessage("msg-2", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    // Existing tracker with followUpDraftId set (dedup via draft existence)
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([
      { threadId: "thread-2", messageId: "msg-2" } as any,
    ]);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("does not process stale trackers when thread is no longer labeled", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi.fn().mockResolvedValue([]),
      getLatestMessageInThread: vi.fn(),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    // Stale tracker rows exist, but should not matter because thread labels drive eligibility.
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([
      { threadId: "thread-stale", messageId: "msg-stale" } as any,
    ]);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(prisma.threadTracker.findMany).not.toHaveBeenCalled();
    expect(provider.getLatestMessageInThread).not.toHaveBeenCalled();
    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("processes new threads with no existing tracker", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-3", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-3", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    // No existing trackers
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-new",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(prisma.threadTracker.create).toHaveBeenCalled();
    expect(generateFollowUpDraft).toHaveBeenCalled();
  });

  it("uses provider snapshot resolver when available", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi.fn().mockResolvedValue([
        {
          id: "thread-inline",
          messages: [mockMessage("msg-inline", OLD_DATE)],
          snippet: "",
        },
      ]),
      getLatestMessageFromThreadSnapshot: vi
        .fn()
        .mockResolvedValue(mockMessage("msg-inline", OLD_DATE)),
      getLatestMessageInThread: vi.fn(),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-inline",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(provider.getLatestMessageFromThreadSnapshot).toHaveBeenCalledWith({
      id: "thread-inline",
      messages: [expect.objectContaining({ id: "msg-inline" })],
    });
    expect(provider.getLatestMessageInThread).not.toHaveBeenCalled();
    expect(applyFollowUpLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-inline",
        messageId: "msg-inline",
      }),
    );
  });

  it("uses provider snapshot resolver result for partial payload providers", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi.fn().mockResolvedValue([
        {
          id: "thread-partial",
          messages: [mockMessage("msg-inline-old", "2026-02-20T10:00:00.000Z")],
          snippet: "",
        },
      ]),
      getLatestMessageFromThreadSnapshot: vi
        .fn()
        .mockResolvedValue(
          mockMessage("msg-refetched", "2026-02-20T12:00:00.000Z"),
        ),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-refetched",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(provider.getLatestMessageFromThreadSnapshot).toHaveBeenCalledWith({
      id: "thread-partial",
      messages: [expect.objectContaining({ id: "msg-inline-old" })],
    });
    expect(applyFollowUpLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-partial",
        messageId: "msg-refetched",
      }),
    );
  });

  it.each([
    "google",
    "microsoft",
  ])("reaches an older candidate beyond a completed page for %s", async (providerName) => {
    const completedThreads = Array.from({ length: 50 }, (_, index) => ({
      id: `completed-${index}`,
      messages: [],
      snippet: "",
    }));
    const provider = createMockProvider({
      getThreadsWithLabel: vi.fn().mockResolvedValue(completedThreads),
      getThreadsWithQuery: vi
        .fn()
        .mockImplementation(async ({ query, pageToken }) => {
          expect(query).toEqual({ labelId: "awaiting-label" });
          return pageToken
            ? { threads: [{ id: "pending", messages: [], snippet: "" }] }
            : { threads: completedThreads, nextPageToken: "older" };
        }),
      getLatestMessageInThread: vi
        .fn()
        .mockImplementation(async (id) =>
          mockAwaitingMessage(`message-${id}`, OLD_DATE),
        ),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue(
      completedThreads.map(({ id }) => ({
        threadId: id,
        messageId: `message-${id}`,
      })) as any,
    );
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-pending",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount({
        account: { provider: providerName },
      } as any),
      logger,
    });

    expect(generateFollowUpDraft).toHaveBeenCalledTimes(1);
    expect(generateFollowUpDraft).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "pending" }),
    );
  });

  it("keeps the candidate budget across pages and ignores overlapping threads", async () => {
    const firstPage = Array.from({ length: 50 }, (_, index) => ({
      id: `thread-${index}`,
      messages: [],
      snippet: "",
    }));
    const secondPage = [
      firstPage[49],
      ...Array.from({ length: 24 }, (_, index) => ({
        id: `older-${index}`,
        messages: [],
        snippet: "",
      })),
    ];
    const provider = createMockProvider({
      getThreadsWithQuery: vi
        .fn()
        .mockResolvedValueOnce({ threads: firstPage, nextPageToken: "second" })
        .mockResolvedValueOnce({ threads: secondPage, nextPageToken: "third" })
        .mockResolvedValueOnce({
          threads: [{ id: "last", messages: [], snippet: "" }],
          nextPageToken: "unused",
        }),
      getLatestMessageInThread: vi
        .fn()
        .mockImplementation(async (id) => mockAwaitingMessage(id, OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue(
      firstPage
        .slice(0, 25)
        .map(({ id }) => ({ threadId: id, messageId: id })) as any,
    );
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(generateFollowUpDraft).toHaveBeenCalledTimes(50);
    expect(provider.getThreadsWithQuery).toHaveBeenCalledTimes(3);
    expect(provider.getThreadsWithQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({
        query: { labelId: "awaiting-label" },
        maxResults: 1,
        pageToken: "third",
        messageFormat: "metadata",
        skipParticipantMessages: true,
      }),
    );
    expect(provider.getLatestMessageInThread).toHaveBeenCalledTimes(75);
  });

  it("stops paging through a large completed backlog", async () => {
    // Recent enough that business-day counting stays cheap across 250 threads.
    const eligibleDate = String(Date.now() - 30 * 24 * 60 * 60 * 1000);
    let page = 0;
    const provider = createMockProvider({
      getThreadsWithQuery: vi
        .fn()
        .mockImplementation(async ({ maxResults }) => {
          page++;
          return {
            threads: Array.from({ length: maxResults }, (_, index) => ({
              id: `completed-${page}-${index}`,
              messages: [],
              snippet: "",
            })),
            nextPageToken: page < 10 ? `page-${page + 1}` : undefined,
          };
        }),
      getLatestMessageInThread: vi
        .fn()
        .mockImplementation(async (id) =>
          mockAwaitingMessage(id, eligibleDate),
        ),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockImplementation((async ({
      where,
    }: {
      where: { threadId: { in: string[] } };
    }) =>
      where.threadId.in.map((threadId) => ({
        threadId,
        messageId: threadId,
      }))) as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(provider.getThreadsWithQuery).toHaveBeenCalledTimes(5);
    expect(provider.getLatestMessageInThread).toHaveBeenCalledTimes(250);
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("stops when the provider repeats a page token without new candidates", async () => {
    const provider = createMockProvider({
      getThreadsWithQuery: vi
        .fn()
        .mockResolvedValue({ threads: [], nextPageToken: "repeated" }),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });
    expect(provider.getThreadsWithQuery).toHaveBeenCalledTimes(2);
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("retries a labeled candidate after the tracker write fails", async () => {
    const message = {
      ...mockAwaitingMessage("partial", OLD_DATE),
      labelIds: ["follow-up-label"],
    };
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "partial", messages: [message], snippet: "" },
        ]),
      getThreadsWithQuery: vi.fn().mockImplementation(async ({ query }) => ({
        threads: query.excludeLabelNames?.length
          ? []
          : [{ id: "partial", messages: [message], snippet: "" }],
      })),
      getLatestMessageInThread: vi.fn().mockResolvedValue(message),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create)
      .mockRejectedValueOnce(new Error("Database unavailable"))
      .mockResolvedValue({ id: "recovered" } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });
    expect(generateFollowUpDraft).toHaveBeenCalledTimes(1);
    expect(prisma.threadTracker.create).toHaveBeenCalledTimes(2);
  });

  it("stops the account run on provider throttling so rate-limit handling sees it", async () => {
    const throttled = Object.assign(
      new Error("Application is over its MailboxConcurrency limit."),
      { statusCode: 429, code: "ApplicationThrottled" },
    );
    const provider = createMockProvider({
      getThreadsWithLabel: vi.fn().mockResolvedValue([
        { id: "thread-a", messages: [], snippet: "" },
        { id: "thread-b", messages: [], snippet: "" },
      ]),
      getLatestMessageInThread: vi.fn().mockRejectedValue(throttled),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    await expect(
      processAccountFollowUps({
        emailAccount: createMockAccount(),
        logger,
      }),
    ).rejects.toBe(throttled);
    expect(provider.getLatestMessageInThread).toHaveBeenCalledTimes(1);
  });

  it("processes the same labeled message only once across repeated runs", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-repeat", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-repeat", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    vi.mocked(prisma.threadTracker.findMany)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { threadId: "thread-repeat", messageId: "msg-repeat" } as any,
      ]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-repeat",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });
    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalledTimes(1);
    expect(generateFollowUpDraft).toHaveBeenCalledTimes(1);
    expect(prisma.threadTracker.create).toHaveBeenCalledTimes(1);
  });

  it("does not notify again when Outlook returns a different provider ID for the same sent message", async () => {
    const sentAt = "2026-01-01T12:00:00.000Z";
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-outlook-repeat", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValueOnce(mockAwaitingMessage("msg-outlook-1", sentAt))
        .mockResolvedValueOnce(mockAwaitingMessage("msg-outlook-2", sentAt)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-outlook-repeat" } as any,
    ]);

    vi.mocked(prisma.threadTracker.findMany)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          threadId: "thread-outlook-repeat",
          messageId: "msg-outlook-1",
          resolved: false,
          sentAt: new Date(sentAt),
        } as any,
      ]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-outlook-repeat",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });
    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    // The second run must see the re-IDed message, so sentAt dedup is what
    // stops the repeat notification.
    expect(provider.getLatestMessageInThread).toHaveBeenNthCalledWith(
      2,
      "thread-outlook-repeat",
    );
    expect(applyFollowUpLabel).toHaveBeenCalledTimes(1);
    expect(sendFollowUpNotification).toHaveBeenCalledTimes(1);
    expect(prisma.threadTracker.create).toHaveBeenCalledTimes(1);
  });

  it("does not notify again when a marked-done Outlook follow-up gets a different provider ID for the same sent message", async () => {
    const sentAt = "2026-01-01T12:00:00.000Z";
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-outlook-marked-done", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(
          mockAwaitingMessage("msg-outlook-marked-done-2", sentAt),
        ),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-outlook-marked-done" } as any,
    ]);

    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([
      {
        threadId: "thread-outlook-marked-done",
        messageId: "msg-outlook-marked-done-1",
        resolved: true,
        sentAt: new Date(sentAt),
        followUpAppliedAt: new Date("2026-01-02T12:00:00.000Z"),
      } as any,
    ]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(sendFollowUpNotification).not.toHaveBeenCalled();
    expect(prisma.threadTracker.create).not.toHaveBeenCalled();
  });

  it("processes the first follow-up when a tracker has no follow-up history yet", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-first-follow-up", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(
          mockAwaitingMessage("msg-first-follow-up", OLD_DATE),
        ),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    vi.mocked(prisma.threadTracker.findMany).mockImplementation(((
      args: any,
    ) => {
      if (args?.where?.OR) return Promise.resolve([]);
      return Promise.resolve([
        {
          threadId: "thread-first-follow-up",
          messageId: "msg-first-follow-up",
          sentAt: new Date(Number(OLD_DATE)),
        } as any,
      ]);
    }) as any);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-first-follow-up",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-first-follow-up",
        messageId: "msg-first-follow-up",
      }),
    );
    expect(generateFollowUpDraft).toHaveBeenCalledTimes(1);
  });

  it("uses sentAt to skip resolved Outlook trackers with a different provider ID", async () => {
    const sentAt = "2026-01-01T12:00:00.000Z";
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-resolved-repeat", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-resolved-new", sentAt)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([
      {
        threadId: "thread-resolved-repeat",
        messageId: "msg-resolved-old",
        resolved: true,
        sentAt: new Date(sentAt),
        followUpAppliedAt: new Date("2026-01-02T12:00:00.000Z"),
      } as any,
    ]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-resolved-repeat",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(prisma.threadTracker.create).not.toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("does not create a second draft when duplicate outbound processing resolved the tracker", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-duplicate-check", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(
          mockAwaitingMessage("msg-duplicate-check", OLD_DATE),
        ),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    let findManyCallCount = 0;
    vi.mocked(prisma.threadTracker.findMany).mockImplementation(((
      args: any,
    ) => {
      findManyCallCount += 1;
      if (findManyCallCount === 1) return Promise.resolve([]);

      // Simulate outbound side effect from a prior processing pass:
      // the prior tracker exists but is resolved=true.
      // If dedup query filters resolved=false, it will miss this row.
      if (args?.where?.resolved === false) return Promise.resolve([]);
      return Promise.resolve([
        {
          threadId: "thread-duplicate-check",
          messageId: "msg-duplicate-check",
        } as any,
      ]);
    }) as any);

    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-duplicate-check",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });
    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalledTimes(1);
    expect(generateFollowUpDraft).toHaveBeenCalledTimes(1);
    expect(prisma.threadTracker.create).toHaveBeenCalledTimes(1);
  });

  it("skips threads where latest message is newer than threshold", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-4", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockMessage("msg-4", RECENT_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    // Thread found but skipped because message is too recent
    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("does not count Saturday and Sunday toward the follow-up threshold", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-11T12:00:00.000Z"));

    const provider = createMockProvider({
      getThreadsWithLabel: vi.fn().mockResolvedValue([
        {
          id: "thread-weekend-skipped",
          messages: [],
          snippet: "",
        },
      ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(
          mockAwaitingMessage(
            "msg-weekend-skipped",
            "2026-05-08T12:00:00.000Z",
          ),
        ),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);

    await processAccountFollowUps({
      emailAccount: createMockAccount({
        followUpAwaitingReplyDays: 3,
        timezone: "UTC",
      }),
      logger,
    });

    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("processes threads that fall within the 15-minute eligibility window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-11T12:00:00.000Z"));
    const twentyMinutesAgo = String(Date.now() - 20 * MINUTE_MS);

    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-window", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-window", twentyMinutesAgo)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-window",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount({
        followUpAwaitingReplyDays: 30 / (24 * 60),
      }),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(generateFollowUpDraft).toHaveBeenCalled();
  });

  it("does not generate drafts when followUpAutoDraftEnabled is false", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-5", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-5", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-5",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount({ followUpAutoDraftEnabled: false }),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(prisma.threadTracker.create).toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("does not generate follow-up drafts when draft replies are turned off", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-7", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-7", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-7",
    } as any);
    vi.mocked(prisma.rule.findUnique).mockResolvedValue({
      enabled: true,
      actions: [{ type: ActionType.LABEL }],
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("skips auto-draft when the latest awaiting message is inbound", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-inbound", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockMessage("msg-inbound", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-inbound",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("does not generate drafts when auto-drafting is disabled globally", async () => {
    envMock.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = true;

    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-6", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-6", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-6",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it("processes TO_REPLY threads when needs-reply follow-up is enabled", async () => {
    const provider = createMockProvider({
      getLabels: vi.fn().mockResolvedValue([
        { id: "awaiting-label", name: "Awaiting Reply" },
        { id: "to-reply-label", name: "To Reply" },
      ] as EmailLabel[]),
      getThreadsWithLabel: vi.fn().mockImplementation(({ labelId }) => {
        if (labelId === "to-reply-label") {
          return Promise.resolve([
            { id: "thread-to-reply", messages: [], snippet: "" },
          ]);
        }
        return Promise.resolve([]);
      }),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockMessage("msg-to-reply", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getLabelsFromDb).mockResolvedValueOnce({
      AWAITING_REPLY: { labelId: "awaiting-label" },
      TO_REPLY: { labelId: "to-reply-label" },
    } as any);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-to-reply",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount({
        followUpAwaitingReplyDays: null,
        followUpNeedsReplyDays: 3,
      }),
      logger,
    });

    expect(applyFollowUpLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-to-reply",
        messageId: "msg-to-reply",
      }),
    );
    expect(generateFollowUpDraft).not.toHaveBeenCalled();
  });

  it.each([
    {
      externalUrl: "https://outlook.office.com/owa/?ItemID=follow-up-1",
      expectedLink:
        "https://outlook.office.com/owa/?ItemID=follow-up-1&ispopout=0",
    },
    { externalUrl: undefined, expectedLink: undefined },
  ])("uses the provider follow-up link or omits it: $externalUrl", async ({
    externalUrl,
    expectedLink,
  }) => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-awaiting-notify", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi.fn().mockResolvedValue({
        ...mockAwaitingMessage("msg-awaiting-notify", OLD_DATE),
        externalUrl,
        subject: "Pricing follow-up",
        headers: {
          from: "user@example.com",
          to: "Demo Contact <contact@example.com>",
          subject: "Pricing follow-up",
          date: new Date(Number(OLD_DATE)).toISOString(),
        },
      }),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-1" } as any,
    ]);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-awaiting-notify",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(sendFollowUpNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: "Pricing follow-up",
        counterpartyName: "Demo Contact",
        counterpartyEmail: "contact@example.com",
        trackerType: ThreadTrackerType.AWAITING,
        threadLinkLabel: "Open in Outlook",
        threadLink: expectedLink,
      }),
    );
  });

  const fullNotificationBody =
    "The provider preview stops early but the email keeps going with enough detail for the user to recognize the thread and decide whether to follow up right away.";

  it.each([
    {
      name: "derives the notification snippet from the message body instead of the provider preview",
      providerSnippet: "The provider preview stops early",
      textPlain: fullNotificationBody,
      expectedSnippet: fullNotificationBody,
    },
    {
      name: "falls back to the provider preview when the message has no body",
      providerSnippet: "Preview from the provider",
      textPlain: "",
      expectedSnippet: "Preview from the provider",
    },
    {
      name: "falls back to the provider preview when reply extraction removes the body",
      providerSnippet: "Preview from the provider",
      textPlain:
        "On Tue, Jul 14, 2026 at 10:00 AM Alex <alex@example.com> wrote:\n> Prior message",
      expectedSnippet: "Preview from the provider",
    },
  ])("$name", async ({ providerSnippet, textPlain, expectedSnippet }) => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-snippet-source", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi.fn().mockResolvedValue({
        ...mockAwaitingMessage("msg-snippet-source", OLD_DATE),
        snippet: providerSnippet,
        textPlain,
        textHtml: "",
      }),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-1" } as any,
    ]);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-snippet-source",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(sendFollowUpNotification).toHaveBeenCalledWith(
      expect.objectContaining({ snippet: expectedSnippet }),
    );
  });

  it("lists labeled threads without message bodies", async () => {
    const provider = createMockProvider();
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(provider.getThreadsWithQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        messageFormat: "metadata",
        skipParticipantMessages: true,
      }),
    );
  });

  it("fetches the full message for the notification snippet when the scan has no body", async () => {
    const metadataMessage = {
      ...mockAwaitingMessage("msg-metadata", OLD_DATE),
      snippet: "Preview from the provider",
      textPlain: undefined,
      textHtml: undefined,
    };
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-metadata", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi.fn().mockResolvedValue(metadataMessage),
      getMessage: vi.fn().mockResolvedValue({
        ...metadataMessage,
        textPlain: fullNotificationBody,
      }),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-1" } as any,
    ]);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-metadata",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(provider.getMessage).toHaveBeenCalledWith("msg-metadata");
    expect(sendFollowUpNotification).toHaveBeenCalledWith(
      expect.objectContaining({ snippet: fullNotificationBody }),
    );
  });

  it("still notifies with the provider snippet when the body fetch fails", async () => {
    const metadataMessage = {
      ...mockAwaitingMessage("msg-body-fails", OLD_DATE),
      snippet: "Preview from the provider",
      textPlain: undefined,
      textHtml: undefined,
    };
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-body-fails", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi.fn().mockResolvedValue(metadataMessage),
      getMessage: vi.fn().mockRejectedValue(new Error("Body fetch failed")),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-1" } as any,
    ]);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-body-fails",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(sendFollowUpNotification).toHaveBeenCalledWith(
      expect.objectContaining({ snippet: "Preview from the provider" }),
    );
  });

  it("appends notification deliveries to existing tracker handles", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-repeat-notify", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-repeat-notify", OLD_DATE)),
    });
    const previousDelivery = {
      messagingChannelId: "channel-1",
      provider: MessagingProvider.SLACK,
      providerThreadId: "C123",
      providerMessageId: "1700000000.000100",
    };
    const nextDelivery = {
      messagingChannelId: "channel-2",
      provider: MessagingProvider.TEAMS,
      providerThreadId: "teams-thread-1",
      providerMessageId: "teams-message-1",
    };

    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-2" } as any,
    ]);
    vi.mocked(sendFollowUpNotification).mockResolvedValue([nextDelivery]);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue({
      id: "tracker-repeat-notify",
    } as any);
    vi.mocked(prisma.threadTracker.update)
      .mockResolvedValueOnce({
        id: "tracker-repeat-notify",
        followUpNotifications: [previousDelivery],
      } as any)
      .mockResolvedValueOnce({ id: "tracker-repeat-notify" } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(prisma.threadTracker.update).toHaveBeenNthCalledWith(2, {
      where: { id: "tracker-repeat-notify" },
      data: {
        followUpNotifications: [previousDelivery, nextDelivery],
      },
    });
  });

  it("uses the sender as the notification counterparty for needs-reply follow-ups", async () => {
    const provider = createMockProvider({
      getLabels: vi.fn().mockResolvedValue([
        { id: "awaiting-label", name: "Awaiting Reply" },
        { id: "to-reply-label", name: "To Reply" },
      ] as EmailLabel[]),
      getThreadsWithLabel: vi.fn().mockImplementation(({ labelId }) => {
        if (labelId === "to-reply-label") {
          return Promise.resolve([
            { id: "thread-needs-reply-notify", messages: [], snippet: "" },
          ]);
        }
        return Promise.resolve([]);
      }),
      getLatestMessageInThread: vi.fn().mockResolvedValue({
        ...mockMessage("msg-needs-reply-notify", OLD_DATE),
        subject: "Customer reply needed",
        headers: {
          from: "Morgan Customer <morgan@customer.com>",
          to: "user@example.com",
          subject: "Customer reply needed",
          date: new Date(Number(OLD_DATE)).toISOString(),
        },
      }),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getLabelsFromDb).mockResolvedValueOnce({
      AWAITING_REPLY: { labelId: "awaiting-label" },
      TO_REPLY: { labelId: "to-reply-label" },
    } as any);
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-2" } as any,
    ]);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-needs-reply-notify",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount({
        followUpAwaitingReplyDays: null,
        followUpNeedsReplyDays: 3,
      }),
      logger,
    });

    expect(sendFollowUpNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: "Customer reply needed",
        counterpartyName: "Morgan Customer",
        counterpartyEmail: "morgan@customer.com",
        trackerType: ThreadTrackerType.NEEDS_REPLY,
      }),
    );
  });

  it("falls back to someone when the selected notification header is empty", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-empty-header", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi.fn().mockResolvedValue({
        ...mockAwaitingMessage("msg-empty-header", OLD_DATE),
        subject: "Missing recipient header",
        headers: {
          from: "user@example.com",
          to: "",
          subject: "Missing recipient header",
          date: new Date(Number(OLD_DATE)).toISOString(),
        },
      }),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-3" } as any,
    ]);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-empty-header",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(sendFollowUpNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: "Missing recipient header",
        counterpartyName: "someone",
        counterpartyEmail: "",
        trackerType: ThreadTrackerType.AWAITING,
      }),
    );
  });

  it("does not re-draft when the same message moves between follow-up types", async () => {
    const provider = createMockProvider({
      getLabels: vi.fn().mockResolvedValue([
        { id: "awaiting-label", name: "Awaiting Reply" },
        { id: "to-reply-label", name: "To Reply" },
      ] as EmailLabel[]),
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([
          { id: "thread-shared", messages: [], snippet: "" },
        ]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-shared", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    vi.mocked(getLabelsFromDb)
      .mockResolvedValueOnce({
        AWAITING_REPLY: { labelId: "awaiting-label" },
        TO_REPLY: { labelId: "to-reply-label" },
      } as any)
      .mockResolvedValueOnce({
        AWAITING_REPLY: { labelId: "awaiting-label" },
        TO_REPLY: { labelId: "to-reply-label" },
      } as any);

    const { Prisma } = await import("@/generated/prisma/client");
    const duplicateError = new Prisma.PrismaClientKnownRequestError(
      "Unique constraint failed",
      { code: "P2002", clientVersion: "5.0.0" },
    );

    let rowType: string | null = null;
    vi.mocked(prisma.threadTracker.findMany).mockImplementation(((
      args: any,
    ) => {
      const requestedType = args?.where?.type;
      if (!rowType) return Promise.resolve([]);
      if (requestedType && rowType === requestedType) {
        return Promise.resolve([
          { threadId: "thread-shared", messageId: "msg-shared" } as any,
        ]);
      }
      if (!requestedType) {
        return Promise.resolve([
          { threadId: "thread-shared", messageId: "msg-shared" } as any,
        ]);
      }
      return Promise.resolve([]);
    }) as any);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockImplementation(((args: any) => {
      const createType = args?.data?.type;
      if (rowType === null) {
        rowType = createType;
        return Promise.resolve({ id: "tracker-shared" } as any);
      }
      return Promise.reject(duplicateError);
    }) as any);
    vi.mocked(prisma.threadTracker.update).mockImplementation(((args: any) => {
      rowType = args?.data?.type ?? rowType;
      return Promise.resolve({ id: "tracker-shared" } as any);
    }) as any);

    const emailAccount = createMockAccount({
      followUpAwaitingReplyDays: 3,
      followUpNeedsReplyDays: 3,
    });

    await processAccountFollowUps({
      emailAccount,
      logger,
    });
    await processAccountFollowUps({
      emailAccount,
      logger,
    });

    expect(generateFollowUpDraft).toHaveBeenCalledTimes(1);
  });

  it("processes multiple threads but skips already-processed ones", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi.fn().mockResolvedValue([
        { id: "thread-old", messages: [], snippet: "" },
        { id: "thread-new", messages: [], snippet: "" },
      ]),
      getLatestMessageInThread: vi.fn().mockImplementation((threadId) => {
        const msgId = threadId === "thread-old" ? "msg-old" : "msg-new";
        return Promise.resolve(mockAwaitingMessage(msgId, OLD_DATE));
      }),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    // Only thread-old has existing tracker
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([
      { threadId: "thread-old", messageId: "msg-old" } as any,
    ]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-new",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    // Only thread-new should be processed
    expect(applyFollowUpLabel).toHaveBeenCalledTimes(1);
    expect(generateFollowUpDraft).toHaveBeenCalledTimes(1);
  });

  it("updates existing tracker instead of creating a new one", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-6", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-6-new", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    // A different message on this thread was already processed.
    // The new latest message should still be processed once.
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([
      { threadId: "thread-6", messageId: "msg-6-old" } as any,
    ]);
    // But findFirst finds an existing unresolved tracker for this thread
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue({
      id: "existing-tracker",
      threadId: "thread-6",
      messageId: "msg-6-old",
    } as any);
    vi.mocked(prisma.threadTracker.update).mockResolvedValue({
      id: "existing-tracker",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    // Should update the existing tracker, not create a new one
    expect(prisma.threadTracker.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "existing-tracker" },
        data: expect.objectContaining({
          messageId: "msg-6-new",
          sentAt: expect.any(Date),
        }),
      }),
    );
    expect(prisma.threadTracker.create).not.toHaveBeenCalled();
    expect(generateFollowUpDraft).toHaveBeenCalled();
  });

  it("falls back when updating existing tracker hits duplicate key conflict", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-7", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-7-new", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue({
      id: "existing-tracker",
      threadId: "thread-7",
      messageId: "msg-7-old",
    } as any);

    const { Prisma } = await import("@/generated/prisma/client");
    const duplicateError = new Prisma.PrismaClientKnownRequestError(
      "Unique constraint failed",
      { code: "P2002", clientVersion: "5.0.0" },
    );
    vi.mocked(prisma.threadTracker.update)
      .mockRejectedValueOnce(duplicateError)
      .mockResolvedValueOnce({
        id: "tracker-7-conflict-row",
      } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    expect(prisma.threadTracker.update).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: { id: "existing-tracker" },
      }),
    );
    expect(prisma.threadTracker.update).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          emailAccountId_threadId_messageId: expect.objectContaining({
            emailAccountId: "account-1",
            threadId: "thread-7",
            messageId: "msg-7-new",
          }),
        },
        data: expect.objectContaining({ resolved: false }),
      }),
    );
    expect(generateFollowUpDraft).toHaveBeenCalledWith(
      expect.objectContaining({ trackerId: "tracker-7-conflict-row" }),
    );
  });

  it("falls back to update on duplicate key conflict during create", async () => {
    const provider = createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-7", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi
        .fn()
        .mockResolvedValue(mockAwaitingMessage("msg-7", OLD_DATE)),
    });
    vi.mocked(createEmailProvider).mockResolvedValue(provider);

    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);

    // Simulate concurrent create hitting unique constraint
    const { Prisma } = await import("@/generated/prisma/client");
    const duplicateError = new Prisma.PrismaClientKnownRequestError(
      "Unique constraint failed",
      { code: "P2002", clientVersion: "5.0.0" },
    );
    vi.mocked(prisma.threadTracker.create).mockRejectedValue(duplicateError);
    vi.mocked(prisma.threadTracker.update).mockResolvedValue({
      id: "tracker-7",
    } as any);

    await processAccountFollowUps({
      emailAccount: createMockAccount(),
      logger,
    });

    // Should fall back to update after duplicate error
    expect(prisma.threadTracker.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          emailAccountId_threadId_messageId: expect.objectContaining({
            emailAccountId: "account-1",
            threadId: "thread-7",
            messageId: "msg-7",
          }),
        },
        data: expect.objectContaining({ resolved: false }),
      }),
    );
    expect(generateFollowUpDraft).toHaveBeenCalled();
  });
});

describe("processAllFollowUpReminders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("counts Gmail 429 failures as rate-limited when no retry state is recorded", async () => {
    vi.mocked(prisma.emailAccount.findMany).mockResolvedValue([
      createMockAccount({
        account: { provider: "google" } as any,
      }),
    ] as any);

    vi.mocked(createEmailProvider).mockRejectedValue(
      Object.assign(new Error("Rate limit exceeded"), {
        cause: {
          status: 429,
          message: "Rate limit exceeded",
        },
      }),
    );

    const result = await processAllFollowUpReminders(logger);

    expect(result).toEqual({
      total: 1,
      success: 0,
      errors: 0,
      rateLimited: 1,
    });
  });
});

describe("processAccountFollowUps - Auto Reminders", () => {
  // Wednesday 16 Dec 2026, 10:00 UTC, and Saturday 19 Dec 2026.
  const WEDNESDAY = new Date("2026-12-16T10:00:00Z");
  const SATURDAY = new Date("2026-12-19T10:00:00Z");

  beforeEach(() => {
    vi.clearAllMocks();
    envMock.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = false;
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([]);
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.threadTracker.create).mockResolvedValue({
      id: "tracker-1",
    } as never);
    vi.mocked(prisma.rule.findUnique).mockResolvedValue(null);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WEDNESDAY);
  });

  function awaitingProvider(
    message: ReturnType<typeof mockMessage> = mockAwaitingMessage(
      "msg-1",
      OLD_DATE,
    ),
  ) {
    return createMockProvider({
      getThreadsWithLabel: vi
        .fn()
        .mockResolvedValue([{ id: "thread-1", messages: [], snippet: "" }]),
      getLatestMessageInThread: vi.fn().mockResolvedValue(message),
      returnSentConversationToInbox: vi
        .fn()
        .mockResolvedValue({ surfaced: true, method: "copied" }),
      removeThreadLabel: vi.fn(),
    });
  }

  async function run(provider: EmailProvider, mode: "OFF" | "AI" | "EXTERNAL") {
    vi.mocked(createEmailProvider).mockResolvedValue(provider);
    await processAccountFollowUps({
      emailAccount: createMockAccount({
        followUpReminderMode: mode,
        followUpAutoDraftEnabled: false,
      } as never),
      logger,
    });
  }

  function ledgerTracker(overrides: Record<string, unknown> = {}) {
    return {
      id: "tracker-old",
      threadId: "thread-1",
      messageId: "msg-1",
      sentAt: new Date(Number(OLD_DATE)),
      type: ThreadTrackerType.AWAITING,
      resolved: false,
      followUpAppliedAt: new Date("2026-12-15T10:00:00Z"),
      reminderReturnedAt: null,
      reminderReturnAttempts: 1,
      ...overrides,
    };
  }

  it.each([
    "AI",
    "EXTERNAL",
  ] as const)("returns an unanswered sent conversation to the inbox and records it, in %s mode", async (mode) => {
    const provider = awaitingProvider();
    await run(provider, mode);

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(provider.returnSentConversationToInbox).toHaveBeenCalledWith(
      "thread-1",
    );
    expect(prisma.threadTracker.update).toHaveBeenCalledWith({
      where: { id: "tracker-1" },
      data: {
        reminderReturnAttempts: { increment: 1 },
        reminderReturnedAt: WEDNESDAY,
      },
    });
  });

  it("leaves a muted conversation alone: no label, draft or return", async () => {
    vi.mocked(prisma.mutedThread.findMany).mockResolvedValueOnce([
      { threadId: "thread-1" },
    ] as never);
    const provider = awaitingProvider();
    await run(provider, "EXTERNAL");

    expect(prisma.mutedThread.findMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: expect.any(String),
        threadId: { in: ["thread-1"] },
      },
      select: { threadId: true },
    });
    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(provider.returnSentConversationToInbox).not.toHaveBeenCalled();
  });

  it("only labels when Auto Reminders are off", async () => {
    const provider = awaitingProvider();
    await run(provider, "OFF");

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(provider.returnSentConversationToInbox).not.toHaveBeenCalled();
  });

  it("holds reminders until a weekday", async () => {
    vi.setSystemTime(SATURDAY);
    const provider = awaitingProvider();
    await run(provider, "AI");

    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(provider.returnSentConversationToInbox).not.toHaveBeenCalled();
  });

  it("records a failed return as an attempt only, so a later run retries it", async () => {
    const provider = awaitingProvider();
    vi.mocked(provider.returnSentConversationToInbox).mockRejectedValue(
      new Error("Graph 503"),
    );
    await run(provider, "AI");

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(prisma.threadTracker.update).toHaveBeenCalledWith({
      where: { id: "tracker-1" },
      data: { reminderReturnAttempts: { increment: 1 } },
    });
  });

  it("does not count a return that surfaced nothing as returned", async () => {
    const provider = awaitingProvider();
    vi.mocked(provider.returnSentConversationToInbox).mockResolvedValue({
      surfaced: false,
      method: "none",
    });
    await run(provider, "AI");

    expect(prisma.threadTracker.update).toHaveBeenCalledWith({
      where: { id: "tracker-1" },
      data: { reminderReturnAttempts: { increment: 1 } },
    });
  });

  it("retries an earlier failed return without labelling or notifying again", async () => {
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([
      ledgerTracker(),
    ] as never);
    const provider = awaitingProvider();
    await run(provider, "AI");

    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(provider.returnSentConversationToInbox).toHaveBeenCalledWith(
      "thread-1",
    );
    expect(prisma.threadTracker.update).toHaveBeenCalledWith({
      where: { id: "tracker-old" },
      data: {
        reminderReturnAttempts: { increment: 1 },
        reminderReturnedAt: WEDNESDAY,
      },
    });
  });

  it.each([
    [
      "was never tried (from before Auto Reminders)",
      { reminderReturnAttempts: 0 },
    ],
    ["has used its attempts", { reminderReturnAttempts: 3 }],
    ["already came back", { reminderReturnedAt: new Date() }],
    ["was answered", { resolved: true }],
  ])("does not retry a reminder that %s", async (_label, overrides) => {
    vi.mocked(prisma.threadTracker.findMany).mockResolvedValue([
      ledgerTracker(overrides),
    ] as never);
    const provider = awaitingProvider();
    await run(provider, "AI");

    expect(provider.returnSentConversationToInbox).not.toHaveBeenCalled();
  });

  it("does not return a conversation whose last message is someone else's", async () => {
    const provider = awaitingProvider(mockMessage("msg-1", OLD_DATE));
    await run(provider, "AI");

    expect(provider.returnSentConversationToInbox).not.toHaveBeenCalled();
  });

  it("in EXTERNAL mode, settles an answered conversation instead of labelling and notifying", async () => {
    vi.mocked(getFollowUpNotificationChannels).mockResolvedValue([
      { id: "channel-1" } as never,
    ]);
    const provider = awaitingProvider(mockMessage("msg-reply", OLD_DATE));
    await run(provider, "EXTERNAL");

    expect(applyFollowUpLabel).not.toHaveBeenCalled();
    expect(sendFollowUpNotification).not.toHaveBeenCalled();
    expect(provider.returnSentConversationToInbox).not.toHaveBeenCalled();
    expect(prisma.threadTracker.updateMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "account-1",
        threadId: "thread-1",
        type: ThreadTrackerType.AWAITING,
        resolved: false,
      },
      data: { resolved: true },
    });
    expect(provider.removeThreadLabel).toHaveBeenCalledWith(
      "thread-1",
      "awaiting-label",
    );
  });

  it("in EXTERNAL mode, still follows up when the AI marked their message as awaiting", async () => {
    vi.mocked(prisma.threadTracker.findFirst).mockResolvedValue({
      id: "tracker-ai",
    } as never);
    const provider = awaitingProvider(mockMessage("msg-reply", OLD_DATE));
    await run(provider, "EXTERNAL");

    expect(applyFollowUpLabel).toHaveBeenCalled();
  });

  it("keeps upstream behaviour in AI mode: an inbound latest message is still followed up", async () => {
    const provider = awaitingProvider(mockMessage("msg-reply", OLD_DATE));
    await run(provider, "AI");

    expect(applyFollowUpLabel).toHaveBeenCalled();
    expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
  });
});
