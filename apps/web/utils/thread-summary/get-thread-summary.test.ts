import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { getEmailAccount, getMockMessage } from "@/__tests__/helpers";
import { aiSummarizeThread } from "@/utils/ai/thread-summary/summarize-thread";
import type { EmailProvider } from "@/utils/email/types";
import { assertHasAiAccess } from "@/utils/premium/limits";
import { getEmailAccountWithAi } from "@/utils/user/get";
import { getThreadSummary } from "./get-thread-summary";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/user/get", () => ({ getEmailAccountWithAi: vi.fn() }));
vi.mock(
  "@/utils/ai/thread-summary/summarize-thread",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/utils/ai/thread-summary/summarize-thread")
    >()),
    aiSummarizeThread: vi.fn(),
  }),
);

const EMAIL_ACCOUNT_ID = "acc-1";
const THREAD_ID = "thread-1";

function message(id: string, minute: number, extra: object = {}) {
  return {
    ...getMockMessage({ id, threadId: THREAD_ID, textHtml: "" }),
    internalDate: String(Date.UTC(2026, 0, 1, 9, minute)),
    ...extra,
  };
}

function providerWith(messages: ReturnType<typeof message>[]) {
  return {
    getThread: vi.fn(async () => ({ id: THREAD_ID, messages, snippet: "" })),
  } as unknown as EmailProvider & { getThread: ReturnType<typeof vi.fn> };
}

describe("getThreadSummary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getEmailAccountWithAi).mockResolvedValue({
      ...getEmailAccount({ id: EMAIL_ACCOUNT_ID }),
      name: null,
    });
    prisma.emailAccount.findUnique.mockResolvedValue({
      mailAutoSummarize: true,
    } as never);
    prisma.threadSummary.findUnique.mockResolvedValue(null);
    vi.mocked(aiSummarizeThread).mockResolvedValue(
      "You are asked to confirm the delivery date.",
    );
  });

  it("summarizes a long conversation once and stores it under its newest message", async () => {
    const provider = providerWith([
      message("m3", 3),
      message("m1", 1),
      message("m2", 2),
    ]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      automatic: true,
    });

    expect(result).toEqual({
      status: "ready",
      summary: "You are asked to confirm the delivery date.",
      lastMessageId: "m3",
      cached: false,
    });
    const [{ messages }] = vi.mocked(aiSummarizeThread).mock.calls[0];
    expect(messages.map((item) => item.id)).toEqual(["m1", "m2", "m3"]);
    expect(prisma.threadSummary.upsert).toHaveBeenCalledWith({
      where: {
        emailAccountId_threadId: {
          emailAccountId: EMAIL_ACCOUNT_ID,
          threadId: THREAD_ID,
        },
      },
      create: {
        emailAccountId: EMAIL_ACCOUNT_ID,
        threadId: THREAD_ID,
        lastMessageId: "m3",
        summary: "You are asked to confirm the delivery date.",
      },
      update: {
        lastMessageId: "m3",
        summary: "You are asked to confirm the delivery date.",
      },
    });
  });

  it("answers from the stored summary without reading the mailbox", async () => {
    prisma.threadSummary.findUnique.mockResolvedValue({
      summary: "Stored line.",
      lastMessageId: "m3",
    } as never);
    const provider = providerWith([]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      knownLastMessageId: "m3",
      automatic: true,
    });

    expect(result).toEqual({
      status: "ready",
      summary: "Stored line.",
      lastMessageId: "m3",
      cached: true,
    });
    expect(provider.getThread).not.toHaveBeenCalled();
    expect(aiSummarizeThread).not.toHaveBeenCalled();
  });

  it("summarizes again once a new message has arrived", async () => {
    prisma.threadSummary.findUnique.mockResolvedValue({
      summary: "Old line.",
      lastMessageId: "m2",
    } as never);
    const provider = providerWith([
      message("m1", 1),
      message("m2", 2),
      message("m3", 3),
    ]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      knownLastMessageId: "m3",
      automatic: true,
    });

    expect(result).toMatchObject({ lastMessageId: "m3", cached: false });
    expect(aiSummarizeThread).toHaveBeenCalledOnce();
  });

  it("leaves drafts out of the summary and the cache key", async () => {
    const provider = providerWith([
      message("m1", 1),
      message("m2", 2),
      message("m3", 3),
      message("draft", 4, { labelIds: ["DRAFT"] }),
    ]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      automatic: true,
    });

    expect(result).toMatchObject({ lastMessageId: "m3" });
    const [{ messages }] = vi.mocked(aiSummarizeThread).mock.calls[0];
    expect(messages.map((item) => item.id)).not.toContain("draft");
  });

  it("skips short conversations on open and remembers the verdict", async () => {
    const provider = providerWith([message("m1", 1), message("m2", 2)]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      automatic: true,
    });

    expect(result).toEqual({ status: "skipped", reason: "short" });
    expect(aiSummarizeThread).not.toHaveBeenCalled();
    expect(prisma.threadSummary.upsert).toHaveBeenCalledWith({
      where: {
        emailAccountId_threadId: {
          emailAccountId: EMAIL_ACCOUNT_ID,
          threadId: THREAD_ID,
        },
      },
      create: {
        emailAccountId: EMAIL_ACCOUNT_ID,
        threadId: THREAD_ID,
        lastMessageId: "m2",
        summary: null,
      },
      update: { lastMessageId: "m2", summary: null },
    });
  });

  it("answers a stored short verdict on open without reading the mailbox", async () => {
    prisma.threadSummary.findUnique.mockResolvedValue({
      summary: null,
      lastMessageId: "m2",
    } as never);
    const provider = providerWith([]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      knownLastMessageId: "m2",
      automatic: true,
    });

    expect(result).toEqual({ status: "skipped", reason: "short" });
    expect(provider.getThread).not.toHaveBeenCalled();
    expect(prisma.threadSummary.upsert).not.toHaveBeenCalled();
  });

  it("summarizes a thread stored as short when asked explicitly", async () => {
    prisma.threadSummary.findUnique.mockResolvedValue({
      summary: null,
      lastMessageId: "m1",
    } as never);
    const provider = providerWith([message("m1", 1)]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      knownLastMessageId: "m1",
      automatic: false,
    });

    expect(result).toMatchObject({ status: "ready", cached: false });
    expect(provider.getThread).toHaveBeenCalledOnce();
    expect(aiSummarizeThread).toHaveBeenCalledOnce();
  });

  it("judges a single reply by its own text, not the quoted history below it", async () => {
    const history = "We discussed the delivery schedule at length. ".repeat(60);
    const provider = providerWith([
      message("m1", 1, {
        textPlain: `Thanks, that works.\n\nOn Mon, Jan 5, 2026 at 9:00 AM Sender <sender@example.com> wrote:\n> ${history}`,
      }),
    ]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      automatic: true,
    });

    expect(result).toEqual({ status: "skipped", reason: "short" });
    expect(aiSummarizeThread).not.toHaveBeenCalled();
  });

  it("summarizes a single forwarded message on open, since the forwarded text counts", async () => {
    const forwarded = "The quarterly report shows higher costs. ".repeat(60);
    const provider = providerWith([
      message("m1", 1, {
        textPlain: `FYI, see below.\n\n---------- Forwarded message ---------\nFrom: Sender <sender@example.com>\nSubject: Report\n\n${forwarded}`,
      }),
    ]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      automatic: true,
    });

    expect(result).toMatchObject({ status: "ready", lastMessageId: "m1" });
    expect(aiSummarizeThread).toHaveBeenCalledOnce();
  });

  it("summarizes a short conversation on explicit request", async () => {
    const provider = providerWith([message("m1", 1)]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      automatic: false,
    });

    expect(result).toMatchObject({ status: "ready", lastMessageId: "m1" });
  });

  it("leaves the on/off decision to the screen that asks, whatever the thread's account has set", async () => {
    // All accounts view: the screen's account has Auto Summarize on and opens
    // a thread of an account that turned it off on its own screen.
    prisma.emailAccount.findUnique.mockResolvedValue({
      mailAutoSummarize: false,
    } as never);
    const provider = providerWith([
      message("m1", 1),
      message("m2", 2),
      message("m3", 3),
    ]);

    const result = await getThreadSummary({
      emailAccountId: EMAIL_ACCOUNT_ID,
      emailProvider: provider,
      threadId: THREAD_ID,
      automatic: true,
    });

    expect(result).toMatchObject({ status: "ready", lastMessageId: "m3" });
    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
  });

  it("refuses accounts without AI access before reading anything", async () => {
    vi.mocked(assertHasAiAccess).mockRejectedValueOnce(
      new Error("Please upgrade for AI access"),
    );
    const provider = providerWith([message("m1", 1)]);

    await expect(
      getThreadSummary({
        emailAccountId: EMAIL_ACCOUNT_ID,
        emailProvider: provider,
        threadId: THREAD_ID,
        automatic: true,
      }),
    ).rejects.toThrow("Please upgrade for AI access");
    expect(prisma.threadSummary.findUnique).not.toHaveBeenCalled();
    expect(provider.getThread).not.toHaveBeenCalled();
  });
});
