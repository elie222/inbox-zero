import { expect, it, vi } from "vitest";
import { getMockMessage, createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { enqueueBackgroundJob } from "@/utils/queue/dispatch";
import { enqueueDigestItem } from "./index";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/queue/dispatch", () => ({ enqueueBackgroundJob: vi.fn() }));

const input = {
  email: getMockMessage({}),
  emailAccountId: "account",
  actionId: "action",
  logger: createTestLogger(),
};

it("propagates lookup failures to the rule executor", async () => {
  prisma.schedule.findUnique.mockRejectedValueOnce(new Error("unavailable"));
  await expect(enqueueDigestItem(input)).rejects.toThrow("unavailable");
  expect(enqueueBackgroundJob).not.toHaveBeenCalled();
});

it("queues only for a configured schedule and binds the job to it", async () => {
  prisma.schedule.findUnique
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ id: "schedule" } as never);
  await expect(enqueueDigestItem(input)).resolves.toEqual({ skipped: true });
  expect(enqueueBackgroundJob).not.toHaveBeenCalled();
  await enqueueDigestItem(input);
  expect(enqueueBackgroundJob).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.objectContaining({ scheduleId: "schedule" }),
    }),
  );
});

it("propagates a rejected queue handoff", async () => {
  prisma.schedule.findUnique.mockResolvedValueOnce({ id: "schedule" } as never);
  vi.mocked(enqueueBackgroundJob).mockRejectedValueOnce(
    new Error("queue unavailable"),
  );
  await expect(enqueueDigestItem(input)).rejects.toThrow("queue unavailable");
});
