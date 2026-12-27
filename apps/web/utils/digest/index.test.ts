import { expect, it, vi } from "vitest";
import { getMockMessage, createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { enqueueBackgroundJob } from "@/utils/queue/dispatch";
import { enqueueDigestItem } from "./index";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/queue/dispatch", () => ({ enqueueBackgroundJob: vi.fn() }));

it("queues only for a configured schedule and binds the job to it", async () => {
  const input = {
    email: getMockMessage({}),
    emailAccountId: "account",
    actionId: "action",
    logger: createTestLogger(),
  };
  prisma.schedule.findUnique
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ id: "schedule" } as never);
  await enqueueDigestItem(input);
  expect(enqueueBackgroundJob).not.toHaveBeenCalled();
  await enqueueDigestItem(input);
  expect(enqueueBackgroundJob).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.objectContaining({ scheduleId: "schedule" }),
    }),
  );
});
