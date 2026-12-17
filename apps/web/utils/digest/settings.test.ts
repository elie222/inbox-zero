import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { saveDigestSchedule, updateDigestItems } from "./settings";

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
    const timeOfDay = new Date("1970-01-01T09:00:00.000Z");
    const saved = {
      intervalDays: 1,
      daysOfWeek: null,
      timeOfDay,
      occurrences: 1,
      lastOccurrenceAt: expect.any(Date),
      nextOccurrenceAt: expect.any(Date),
    };
    expect(prisma.schedule.upsert).toHaveBeenCalledWith({
      where: { emailAccountId: "acc-1" },
      create: { emailAccountId: "acc-1", ...saved },
      update: saved,
    });
  });

  it("refuses more occurrences than a schedule can hold before computing it", async () => {
    await expect(
      saveDigestSchedule({
        emailAccountId: "acc-1",
        userId: "user-1",
        input: {
          intervalDays: 1,
          daysOfWeek: null,
          timeOfDay: new Date("1970-01-01T09:00:00.000Z"),
          occurrences: 1_000_000_000,
        },
      }),
    ).rejects.toThrow("at most 24 times");
    expect(prisma.schedule.upsert).not.toHaveBeenCalled();
  });
});

describe("updateDigestItems", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports per rule what changed and skips rules it may not change", async () => {
    // Only acc-1's rules are found, so a lookup without the account fails.
    prisma.rule.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: string; emailAccountId?: string };
    }) =>
      where.emailAccountId === "acc-1"
        ? ({
            r1: { id: "r1", actions: [], organizationRuleId: null },
            r2: {
              id: "r2",
              actions: [{ type: "DIGEST" }],
              organizationRuleId: null,
            },
            r3: { id: "r3", actions: [], organizationRuleId: "org-rule" },
            r4: { id: "r4", actions: [], organizationRuleId: null },
          }[where.id] ?? null)
        : null) as never);

    const result = await updateDigestItems({
      emailAccountId: "acc-1",
      userId: "user-1",
      logger: createTestLogger(),
      ruleDigestPreferences: {
        r1: true,
        r2: false,
        r3: true,
        r4: false,
        missing: true,
      },
    });

    expect(result.rules).toEqual([
      { ruleId: "r1", outcome: "added" },
      { ruleId: "r2", outcome: "removed" },
      { ruleId: "r3", outcome: "skipped" },
      { ruleId: "r4", outcome: "unchanged" },
      { ruleId: "missing", outcome: "skipped" },
    ]);
    expect(prisma.action.create).toHaveBeenCalledOnce();
    expect(prisma.action.deleteMany).toHaveBeenCalledOnce();
    for (const ruleId of ["r1", "r2", "r3", "r4", "missing"]) {
      expect(prisma.rule.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: ruleId, emailAccountId: "acc-1" },
        }),
      );
    }
  });
});
