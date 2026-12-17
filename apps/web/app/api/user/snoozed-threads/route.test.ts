import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { SnoozedThreadStatus } from "@/generated/prisma/enums";
import prisma from "@/utils/__mocks__/prisma";
import { GET } from "./route";

vi.mock("@/utils/prisma");
const emailProvider = vi.hoisted(() => ({
  getLatestMessageInThread: vi.fn(),
}));

vi.mock("@/utils/middleware", async () => {
  const { createWithEmailProviderTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithEmailProviderTestMiddleware(emailProvider);
});

it("lists preparations that may have started archiving, including legacy receipts", async () => {
  prisma.snoozedThread.findMany.mockResolvedValue([]);

  const response = await GET(
    new NextRequest("http://localhost/api/user/snoozed-threads"),
    { params: Promise.resolve({}) },
  );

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
    },
    {
      id: "s2",
      threadId: "gone",
      scheduledFor: new Date("2026-12-19T08:00:00Z"),
      status: SnoozedThreadStatus.PENDING,
    },
  ] as never);
  emailProvider.getLatestMessageInThread.mockImplementation(
    async (threadId: string) => {
      if (threadId === "gone") throw new Error("not found");
      return {
        id: "m1",
        subject: "Quarterly numbers",
        headers: { from: "Anna <anna@example.com>" },
        snippet: "See attached",
        date: "2026-12-16T10:00:00Z",
      };
    },
  );

  const response = await GET(
    new NextRequest("http://localhost/api/user/snoozed-threads"),
    { params: Promise.resolve({}) },
  );
  const body = await response.json();

  expect(body.threads).toEqual([
    expect.objectContaining({
      threadId: "t1",
      messageId: "m1",
      subject: "Quarterly numbers",
      from: "Anna <anna@example.com>",
      snippet: "See attached",
    }),
    expect.objectContaining({ threadId: "gone" }),
  ]);
  expect(body.threads[1].subject).toBeUndefined();
});
