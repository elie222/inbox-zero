import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { saveDigestSchedule } from "./settings";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/premium/server", () => ({
  assertCanUseDigests: vi.fn(),
}));

describe("saveDigestSchedule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refuses a schedule with neither days of the week nor an interval", async () => {
    await expect(
      saveDigestSchedule({
        emailAccountId: "acc-1",
        userId: "user-1",
        input: {
          intervalDays: null,
          daysOfWeek: null,
          timeOfDay: new Date("1970-01-01T09:00:00.000Z"),
          occurrences: 1,
        },
      }),
    ).rejects.toThrow("Choose days of the week or an interval in days.");
    expect(prisma.schedule.upsert).not.toHaveBeenCalled();
  });

  it("saves a daily schedule", async () => {
    prisma.schedule.upsert.mockResolvedValue({
      nextOccurrenceAt: new Date("2026-12-18T09:00:00.000Z"),
    } as never);

    const result = await saveDigestSchedule({
      emailAccountId: "acc-1",
      userId: "user-1",
      input: {
        intervalDays: 1,
        daysOfWeek: null,
        timeOfDay: new Date("1970-01-01T09:00:00.000Z"),
        occurrences: 1,
      },
    });

    expect(result.success).toBe(true);
    expect(prisma.schedule.upsert).toHaveBeenCalledOnce();
  });
});
