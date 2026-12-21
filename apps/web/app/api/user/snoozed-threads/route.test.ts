import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { SnoozeMode, SnoozedThreadStatus } from "@/generated/prisma/enums";
import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import { unsnoozeThreads } from "@/utils/snooze/unsnooze";
import {
  DETAIL_LOOKUP_CONCURRENCY,
  SNOOZED_THREADS_PAGE_SIZE,
} from "@/utils/snooze/list";
import { DELETE, GET } from "./route";

vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider");
vi.mock("@/utils/snooze/unsnooze");
const emailProvider = vi.hoisted(() => ({
  getLatestMessageInThread: vi.fn(),
  prepareMessageReads: vi.fn(),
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
  prisma.emailAccount.findFirst.mockResolvedValue({
    account: { provider: "microsoft" },
  } as never);
  emailProvider.prepareMessageReads.mockResolvedValue(undefined);
  vi.mocked(createEmailProvider).mockResolvedValue(emailProvider as never);
});

function listRequest(search = "") {
  return GET(
    new NextRequest(`http://localhost/api/user/snoozed-threads${search}`),
    { params: Promise.resolve({}) },
  );
}

// Zero-padded ids sort as text in the order they are listed here, the same
// order the database returns rows that share a due time and creation time.
function reminderId(index: number) {
  return `s${String(index).padStart(3, "0")}`;
}

function reminderRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: reminderId(index),
    threadId: `t${index}`,
    scheduledFor: new Date("2026-12-18T08:00:00Z"),
    createdAt: new Date("2026-12-10T08:00:00Z"),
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
    expect.objectContaining({ id: reminderId(0), threadId: "t0" }),
  ]);
  expect(body.threads[0].subject).toBeUndefined();
});

it("reads no mailbox details for an account the user no longer owns", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue(reminderRows(1) as never);
  prisma.emailAccount.findFirst.mockResolvedValue(null);

  const body = await (await listRequest()).json();

  expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: "email-account-1", userId: "user-1" },
    }),
  );
  expect(createEmailProvider).not.toHaveBeenCalled();
  expect(emailProvider.getLatestMessageInThread).not.toHaveBeenCalled();
  expect(body.threads[0].subject).toBeUndefined();
});

it("loads shared mailbox metadata once before the parallel lookups", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue(reminderRows(3) as never);
  const calls: string[] = [];
  emailProvider.prepareMessageReads.mockImplementation(async () => {
    calls.push("prepare:start");
    await new Promise((resolve) => setTimeout(resolve, 1));
    calls.push("prepare:end");
  });
  emailProvider.getLatestMessageInThread.mockImplementation(
    async (threadId: string) => {
      calls.push(threadId);
      return null;
    },
  );

  await listRequest();

  expect(emailProvider.prepareMessageReads).toHaveBeenCalledOnce();
  expect(calls).toEqual(["prepare:start", "prepare:end", "t0", "t1", "t2"]);
});

it("still adds details when preparing the lookups fails", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue(reminderRows(1) as never);
  emailProvider.prepareMessageReads.mockRejectedValue(new Error("throttled"));
  emailProvider.getLatestMessageInThread.mockResolvedValue({
    id: "m1",
    subject: "Quarterly numbers",
    headers: {},
  });

  const body = await (await listRequest()).json();

  expect(body.threads[0].subject).toBe("Quarterly numbers");
});

it("pages reminders so every row on a page gets its mailbox details", async () => {
  const rows = reminderRows(SNOOZED_THREADS_PAGE_SIZE + 1);
  const ids = rows.map((row) => row.id);
  expect(ids).toEqual([...ids].sort());
  prisma.snoozedThread.findMany.mockResolvedValue(rows as never);
  emailProvider.getLatestMessageInThread.mockImplementation(
    async (threadId: string) => ({
      id: `m-${threadId}`,
      subject: `Subject ${threadId}`,
      headers: { from: "Anna <anna@example.com>" },
    }),
  );

  const body = await (await listRequest()).json();

  expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ take: SNOOZED_THREADS_PAGE_SIZE + 1 }),
  );
  expect(body.threads).toHaveLength(SNOOZED_THREADS_PAGE_SIZE);
  expect(body.nextCursor).toBe(
    `2026-12-18T08:00:00.000Z_2026-12-10T08:00:00.000Z_${reminderId(SNOOZED_THREADS_PAGE_SIZE - 1)}`,
  );
  expect(
    body.threads.every((thread: { subject?: string }) => thread.subject),
  ).toBe(true);
});

it("leaves part of the mailbox's request limit free while adding details", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue(reminderRows(10) as never);
  let inFlight = 0;
  let mostInFlight = 0;
  emailProvider.getLatestMessageInThread.mockImplementation(async () => {
    inFlight++;
    mostInFlight = Math.max(mostInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight--;
    return null;
  });

  await listRequest();

  expect(emailProvider.getLatestMessageInThread).toHaveBeenCalledTimes(10);
  expect(mostInFlight).toBe(DETAIL_LOOKUP_CONCURRENCY);
  expect(DETAIL_LOOKUP_CONCURRENCY).toBeLessThan(4);
});

it("starts a page after the previous page's last reminder, by due time, creation time and id", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue([]);
  const dueAt = new Date("2026-12-18T08:00:00.000Z");
  const createdAt = new Date("2026-12-10T08:00:00.000Z");
  const cursor = "2026-12-18T08:00:00.000Z_2026-12-10T08:00:00.000Z_s49";

  const response = await listRequest(`?after=${encodeURIComponent(cursor)}`);

  expect(response.status).toBe(200);
  const query = prisma.snoozedThread.findMany.mock.calls[0]?.[0];
  expect(query).not.toHaveProperty("skip");
  // Later due times, then every Someday reminder, then the rest of this due
  // time in the list's order: newer first, then by id.
  expect(query?.where?.AND).toEqual([
    {
      OR: [
        { scheduledFor: { gt: dueAt } },
        { scheduledFor: null },
        { scheduledFor: dueAt, createdAt: { lt: createdAt } },
        { scheduledFor: dueAt, createdAt, id: { gt: "s49" } },
      ],
    },
  ]);
});

it("continues among Someday reminders after a Someday cursor", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue([]);
  const createdAt = new Date("2026-12-10T08:00:00.000Z");
  const cursor = "someday_2026-12-10T08:00:00.000Z_s49";

  const response = await listRequest(`?after=${encodeURIComponent(cursor)}`);

  expect(response.status).toBe(200);
  const query = prisma.snoozedThread.findMany.mock.calls[0]?.[0];
  expect(query?.where?.AND).toEqual([
    {
      OR: [
        { scheduledFor: null, createdAt: { lt: createdAt } },
        { scheduledFor: null, createdAt, id: { gt: "s49" } },
      ],
    },
  ]);
});

it("ends a page of Someday reminders with a Someday cursor", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue(
    reminderRows(SNOOZED_THREADS_PAGE_SIZE + 1).map((row) => ({
      ...row,
      scheduledFor: null,
      mode: SnoozeMode.SOMEDAY,
    })) as never,
  );
  emailProvider.getLatestMessageInThread.mockResolvedValue(null);

  const body = await (await listRequest()).json();

  expect(body.nextCursor).toBe(
    `someday_2026-12-10T08:00:00.000Z_${reminderId(SNOOZED_THREADS_PAGE_SIZE - 1)}`,
  );
});

it("rejects a malformed page cursor before querying", async () => {
  // The real middleware answers a validation error with a 400.
  await expect(listRequest("?after=99999999")).rejects.toThrow(
    "Invalid string",
  );
  expect(prisma.snoozedThread.findMany).not.toHaveBeenCalled();
});

it("ends the pages when no reminder is left", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue(reminderRows(2) as never);
  emailProvider.getLatestMessageInThread.mockResolvedValue(null);

  const body = await (await listRequest()).json();

  expect(body.nextCursor).toBeNull();
});

it("removes only the reminder the row showed", async () => {
  vi.mocked(unsnoozeThreads).mockResolvedValue({
    unsnoozedThreadIds: ["t1"],
    failedThreadIds: [],
  });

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
