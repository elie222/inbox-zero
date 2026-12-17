import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { SnoozeMode, SnoozedThreadStatus } from "@/generated/prisma/enums";
import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { unsnoozeThreads } from "@/utils/snooze/unsnooze";
import { SNOOZED_THREADS_PAGE_SIZE } from "@/utils/snooze/list";
import { DELETE, GET } from "./route";

vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider");
vi.mock("@/utils/snooze/unsnooze");
const emailProvider = vi.hoisted(() => ({
  getLatestMessageInThread: vi.fn(),
}));

vi.mock("@/utils/middleware", async () => {
  const {
    createWithEmailAccountTestMiddleware,
    createWithEmailProviderTestMiddleware,
  } = await vi.importActual<typeof import("@/__tests__/helpers")>(
    "@/__tests__/helpers",
  );
  return {
    ...createWithEmailAccountTestMiddleware(),
    ...createWithEmailProviderTestMiddleware(emailProvider),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  prisma.emailAccount.findUnique.mockResolvedValue({
    account: { provider: "microsoft" },
  } as never);
  vi.mocked(createEmailProvider).mockResolvedValue(emailProvider as never);
});

function listRequest(search = "") {
  return GET(
    new NextRequest(`http://localhost/api/user/snoozed-threads${search}`),
    { params: Promise.resolve({}) },
  );
}

function reminderRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `s${index}`,
    threadId: `t${index}`,
    scheduledFor: new Date("2026-12-18T08:00:00Z"),
    status: SnoozedThreadStatus.PENDING,
    mode: SnoozeMode.REGARDLESS,
  }));
}

it("lists preparations that may have started archiving, including legacy receipts", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue([]);

  const response = await listRequest();

  expect(response.status).toBe(200);
  expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        emailAccountId: "email-account-1",
        OR: [
          {
            status: {
              in: [SnoozedThreadStatus.PENDING, SnoozedThreadStatus.EXECUTING],
            },
          },
          {
            status: SnoozedThreadStatus.PREPARING,
            OR: [{ archiveStarted: true }, { clientMutationPayloadHash: null }],
          },
        ],
      },
    }),
  );
});

it("adds each reminder's latest subject and sender from the mailbox", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue([
    {
      id: "s1",
      threadId: "t1",
      scheduledFor: new Date("2026-12-18T08:00:00Z"),
      status: SnoozedThreadStatus.PENDING,
      mode: SnoozeMode.REGARDLESS,
    },
    {
      id: "s2",
      threadId: "gone",
      scheduledFor: null,
      status: SnoozedThreadStatus.PENDING,
      mode: SnoozeMode.SOMEDAY,
    },
  ] as never);
  emailProvider.getLatestMessageInThread.mockImplementation(
    async (threadId: string) => {
      if (threadId === "gone") throw new Error("not found");
      return {
        id: "m1",
        externalUrl: "https://outlook.office.com/mail/m1",
        subject: "Quarterly numbers",
        headers: { from: "Anna <anna@example.com>" },
        snippet: "See attached",
        date: "2026-12-16T10:00:00Z",
      };
    },
  );

  const body = await (await listRequest()).json();

  expect(body.threads).toEqual([
    expect.objectContaining({
      threadId: "t1",
      messageId: "m1",
      externalUrl: "https://outlook.office.com/mail/m1",
      subject: "Quarterly numbers",
      from: "Anna <anna@example.com>",
      snippet: "See attached",
    }),
    expect.objectContaining({
      threadId: "gone",
      scheduledFor: null,
      mode: "someday",
    }),
  ]);
  expect(body.threads[1].subject).toBeUndefined();
});

it("lists reminders from the database when the mailbox cannot be reached", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue(reminderRows(1) as never);
  vi.mocked(createEmailProvider).mockRejectedValue(new Error("rate limited"));

  const response = await listRequest();
  const body = await response.json();

  expect(response.status).toBe(200);
  expect(body.threads).toEqual([
    expect.objectContaining({ id: "s0", threadId: "t0" }),
  ]);
  expect(body.threads[0].subject).toBeUndefined();
});

it("pages reminders so every row on a page gets its mailbox details", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue(
    reminderRows(SNOOZED_THREADS_PAGE_SIZE + 1) as never,
  );
  emailProvider.getLatestMessageInThread.mockImplementation(
    async (threadId: string) => ({
      id: `m-${threadId}`,
      subject: `Subject ${threadId}`,
      headers: { from: "Anna <anna@example.com>" },
    }),
  );

  const body = await (await listRequest("?offset=50")).json();

  expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ skip: 50, take: SNOOZED_THREADS_PAGE_SIZE + 1 }),
  );
  expect(body.threads).toHaveLength(SNOOZED_THREADS_PAGE_SIZE);
  expect(body.nextOffset).toBe(100);
  expect(
    body.threads.every((thread: { subject?: string }) => thread.subject),
  ).toBe(true);
});

it("ends the pages when no reminder is left", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue(reminderRows(2) as never);
  emailProvider.getLatestMessageInThread.mockResolvedValue(null);

  const body = await (await listRequest()).json();

  expect(body.nextOffset).toBeNull();
});

it("removes only the reminder the row showed", async () => {
  vi.mocked(unsnoozeThreads).mockResolvedValue({ unsnoozedThreadIds: ["t1"] });

  const response = await DELETE(
    new NextRequest("http://localhost/api/user/snoozed-threads", {
      method: "DELETE",
      body: JSON.stringify({ threadIds: ["t1"], ids: ["s1"] }),
    }),
    { params: Promise.resolve({}) },
  );

  expect(response.status).toBe(200);
  expect(unsnoozeThreads).toHaveBeenCalledWith(
    expect.objectContaining({ threadIds: ["t1"], snoozedThreadIds: ["s1"] }),
  );
});
