import { beforeEach, expect, it, vi } from "vitest";
import { getMockMessage, createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { enqueueBackgroundJob } from "@/utils/queue/dispatch";
import { enqueueDigestItem } from "./index";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/queue/dispatch", () => ({ enqueueBackgroundJob: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
});

const input = {
  email: getMockMessage({}),
  emailAccountId: "account",
  actionId: "action",
  actionCreatedAt: new Date("2026-01-02"),
  logger: createTestLogger(),
};

it("reports lookup failures without aborting rule execution", async () => {
  prisma.schedule.findUnique.mockRejectedValue(new Error("unavailable"));
  await expect(enqueueDigestItem(input)).resolves.toMatchObject({
    success: false,
    errorCode: "DIGEST_SCHEDULE_LOOKUP_FAILED",
  });
  expect(prisma.schedule.findUnique).toHaveBeenCalledTimes(3);
  expect(enqueueBackgroundJob).not.toHaveBeenCalled();
});

it("skips a replacement schedule after a transient lookup failure", async () => {
  prisma.schedule.findUnique
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce({
      id: "replacement",
      createdAt: new Date("2026-01-03"),
    } as never);
  await expect(enqueueDigestItem(input)).resolves.toEqual({ skipped: true });
  expect(enqueueBackgroundJob).not.toHaveBeenCalled();
});

it("queues only for a configured schedule and binds the job to it", async () => {
  prisma.schedule.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
    id: "schedule",
    createdAt: new Date("2026-01-01"),
  } as never);
  await expect(enqueueDigestItem(input)).resolves.toEqual({ skipped: true });
  expect(enqueueBackgroundJob).not.toHaveBeenCalled();
  expect(prisma.schedule.findUnique).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        emailAccountId: input.emailAccountId,
        nextOccurrenceAt: { not: null },
      },
    }),
  );
  await enqueueDigestItem(input);
  expect(enqueueBackgroundJob).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.objectContaining({ scheduleId: "schedule" }),
    }),
  );
});

it("reports a rejected queue handoff without aborting rule execution", async () => {
  prisma.schedule.findUnique.mockResolvedValueOnce({
    id: "schedule",
    createdAt: new Date("2026-01-01"),
  } as never);
  vi.mocked(enqueueBackgroundJob).mockRejectedValueOnce(
    new Error("queue unavailable"),
  );
  await expect(enqueueDigestItem(input)).resolves.toMatchObject({
    success: false,
    errorCode: "DIGEST_ENQUEUE_FAILED",
  });
});
