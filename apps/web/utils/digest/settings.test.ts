import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import {
  moveDigestTimeOfDay,
  saveDigestSchedule,
  toggleDigest,
  updateDigestItems,
} from "./settings";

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

describe("saveDigestSchedule digest count", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.schedule.upsert.mockResolvedValue({
      nextOccurrenceAt: null,
    } as never);
  });

  const save = (input: {
    intervalDays: number | null;
    daysOfWeek: number | null;
    occurrences: number;
  }) =>
    saveDigestSchedule({
      emailAccountId: "acc-1",
      userId: "user-1",
      input: { ...input, timeOfDay: new Date("1970-01-01T09:00:00.000Z") },
    });

  it("refuses more digests per interval than it has days, which would arrive as one", async () => {
    await expect(
      save({ intervalDays: 1, daysOfWeek: null, occurrences: 2 }),
    ).rejects.toThrow("at most once a day");
    await expect(
      save({ intervalDays: null, daysOfWeek: 32, occurrences: 2 }),
    ).rejects.toThrow("at most once a day");
    expect(prisma.schedule.upsert).not.toHaveBeenCalled();

    await save({ intervalDays: 7, daysOfWeek: null, occurrences: 7 });
    expect(prisma.schedule.upsert).toHaveBeenCalledOnce();
  });

  it("refuses more than one digest per interval on a weekday schedule", async () => {
    // A 14-day interval with weekdays starts on one of them, so 7 digests
    // would not fall every second day.
    await expect(
      save({ intervalDays: 14, daysOfWeek: 32, occurrences: 7 }),
    ).rejects.toThrow("must be 1 for a weekday schedule");
    await expect(
      save({ intervalDays: 7, daysOfWeek: 2, occurrences: 7 }),
    ).rejects.toThrow("must be 1 for a weekday schedule");
    expect(prisma.schedule.upsert).not.toHaveBeenCalled();

    await save({ intervalDays: 14, daysOfWeek: 32, occurrences: 1 });
    await save({ intervalDays: 14, daysOfWeek: null, occurrences: 7 });
    expect(prisma.schedule.upsert).toHaveBeenCalledTimes(2);
  });

  it("refuses digests that would not be evenly spaced in whole days", async () => {
    // The scheduler would send these every 3 days, not twice a week.
    await expect(
      save({ intervalDays: 7, daysOfWeek: null, occurrences: 2 }),
    ).rejects.toThrow("occurrences must divide intervalDays");
    expect(prisma.schedule.upsert).not.toHaveBeenCalled();

    await save({ intervalDays: 6, daysOfWeek: null, occurrences: 2 });
    await save({ intervalDays: 7, daysOfWeek: null, occurrences: 1 });
    expect(prisma.schedule.upsert).toHaveBeenCalledTimes(2);
  });
});

describe("saveDigestSchedule on a digest that must still be on", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const input = {
    intervalDays: 7,
    daysOfWeek: null,
    occurrences: 1,
    timeOfDay: new Date("1970-01-01T09:00:00.000Z"),
  };

  it("changes only the schedule that was read, never creating one", async () => {
    prisma.schedule.updateMany.mockResolvedValue({ count: 1 });

    await saveDigestSchedule({
      emailAccountId: "acc-1",
      userId: "user-1",
      input,
      expectedScheduleId: "sched-1",
    });

    expect(prisma.schedule.updateMany).toHaveBeenCalledWith({
      where: { id: "sched-1", emailAccountId: "acc-1" },
      data: expect.objectContaining({ intervalDays: 7, occurrences: 1 }),
    });
    expect(prisma.schedule.upsert).not.toHaveBeenCalled();
  });

  it("refuses when the digest was turned off since the read", async () => {
    prisma.schedule.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      saveDigestSchedule({
        emailAccountId: "acc-1",
        userId: "user-1",
        input,
        expectedScheduleId: "sched-1",
      }),
    ).rejects.toThrow("Read its settings again");
    expect(prisma.schedule.upsert).not.toHaveBeenCalled();
  });
});

describe("moveDigestTimeOfDay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Local times, as the scheduler reads a time of day with getHours.
  const nextDigest = new Date(2026, 5, 15, 9, 0);
  const tenOClock = new Date(1970, 0, 1, 10, 0);

  it("keeps the day of the next digest of a 14-day schedule", async () => {
    prisma.schedule.findFirst.mockResolvedValue({
      intervalDays: 14,
      daysOfWeek: null,
      occurrences: 1,
      nextOccurrenceAt: nextDigest,
    } as never);
    prisma.schedule.updateMany.mockResolvedValue({ count: 1 });

    const result = await moveDigestTimeOfDay({
      emailAccountId: "acc-1",
      userId: "user-1",
      timeOfDay: tenOClock,
      expectedScheduleId: "sched-1",
    });

    const moved = new Date(2026, 5, 15, 10, 0);
    expect(prisma.schedule.updateMany).toHaveBeenCalledWith({
      where: {
        id: "sched-1",
        emailAccountId: "acc-1",
        nextOccurrenceAt: nextDigest,
      },
      data: { timeOfDay: tenOClock, nextOccurrenceAt: moved },
    });
    expect(result.nextOccurrenceAt).toBe(moved.toISOString());
  });

  it("refuses when the digest was turned off, sent or changed since the read", async () => {
    prisma.schedule.findFirst.mockResolvedValue(null);
    await expect(
      moveDigestTimeOfDay({
        emailAccountId: "acc-1",
        userId: "user-1",
        timeOfDay: tenOClock,
        expectedScheduleId: "sched-1",
      }),
    ).rejects.toThrow("Read its settings again");
    expect(prisma.schedule.updateMany).not.toHaveBeenCalled();

    prisma.schedule.findFirst.mockResolvedValue({
      intervalDays: 14,
      daysOfWeek: null,
      occurrences: 1,
      nextOccurrenceAt: nextDigest,
    } as never);
    prisma.schedule.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      moveDigestTimeOfDay({
        emailAccountId: "acc-1",
        userId: "user-1",
        timeOfDay: tenOClock,
        expectedScheduleId: "sched-1",
      }),
    ).rejects.toThrow("Read its settings again");
    expect(prisma.schedule.upsert).not.toHaveBeenCalled();
  });
});

describe("toggleDigest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Each write returns its own pending operation, so the test can tell which
  // ones were handed to the transaction rather than awaited on their own.
  function batchWrites({ newsletterActions = [] as { type: string }[] } = {}) {
    const upsert = Promise.resolve({ nextOccurrenceAt: null });
    const create = Promise.resolve({});
    prisma.schedule.upsert.mockReturnValue(upsert as never);
    prisma.action.create.mockReturnValue(create as never);
    prisma.rule.findFirst.mockResolvedValue({
      id: "newsletter",
      actions: newsletterActions,
    } as never);
    prisma.$transaction.mockImplementation((async (
      operations: Promise<unknown>[],
    ) => Promise.all(operations)) as never);
    return { upsert, create };
  }

  function transactionOperations() {
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    const [operations] = prisma.$transaction.mock.calls[0] as unknown as [
      unknown[],
    ];
    return operations;
  }

  it("saves the schedule and the newsletter rule's digest action in one transaction", async () => {
    const { upsert, create } = batchWrites();
    const schedule = {
      intervalDays: 7,
      daysOfWeek: 32,
      occurrences: 1,
      timeOfDay: new Date("1970-01-01T08:30:00.000Z"),
    };

    await toggleDigest({
      emailAccountId: "acc-1",
      userId: "user-1",
      enabled: true,
      schedule,
    });

    expect(prisma.schedule.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          emailAccountId: "acc-1",
          ...schedule,
        }),
        update: expect.objectContaining(schedule),
      }),
    );
    expect(prisma.action.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ ruleId: "newsletter", type: "DIGEST" }),
    });
    // A batch transaction commits both writes or neither.
    expect(transactionOperations()).toEqual([upsert, create]);
  });

  it("keeps the schedule of a digest already on when none is given", async () => {
    const { upsert } = batchWrites({ newsletterActions: [{ type: "DIGEST" }] });

    await toggleDigest({
      emailAccountId: "acc-1",
      userId: "user-1",
      enabled: true,
    });

    expect(prisma.schedule.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ intervalDays: 1, daysOfWeek: 127 }),
        update: {},
      }),
    );
    // The newsletter rule already feeds the digest: no second action.
    expect(prisma.action.create).not.toHaveBeenCalled();
    expect(transactionOperations()).toEqual([upsert]);
  });

  // Like Prisma, a write runs only when it is awaited or handed to a
  // transaction, and a failed transaction undoes the writes it ran.
  function fakeDatabase({ failNewsletterWrite = false } = {}) {
    const db: { schedule: unknown } = { schedule: null };
    const lazyWrite = (write: () => unknown) => {
      let running: Promise<unknown> | undefined;
      const run = () => {
        running ??= Promise.resolve().then(write);
        return running;
      };
      return {
        run,
        // biome-ignore lint/suspicious/noThenProperty: mimics a lazy Prisma write
        then: (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (error: unknown) => unknown,
        ) => run().then(onFulfilled, onRejected),
      };
    };
    prisma.rule.findFirst.mockResolvedValue({
      id: "newsletter",
      actions: [],
    } as never);
    prisma.schedule.upsert.mockImplementation(((args: { create: unknown }) =>
      lazyWrite(() => {
        db.schedule = args.create;
        return { nextOccurrenceAt: null };
      })) as never);
    prisma.action.create.mockImplementation((() =>
      lazyWrite(() => {
        if (failNewsletterWrite) throw new Error("write failed");
        return {};
      })) as never);
    prisma.$transaction.mockImplementation((async (
      operations: { run: () => Promise<unknown> }[],
    ) => {
      const before = db.schedule;
      try {
        const results: unknown[] = [];
        for (const operation of operations) results.push(await operation.run());
        return results;
      } catch (error) {
        db.schedule = before;
        throw error;
      }
    }) as never);
    return db;
  }

  it("leaves no schedule when the newsletter rule's action cannot be saved", async () => {
    const db = fakeDatabase({ failNewsletterWrite: true });

    await expect(
      toggleDigest({
        emailAccountId: "acc-1",
        userId: "user-1",
        enabled: true,
      }),
    ).rejects.toThrow("write failed");
    // A schedule written before the transaction would survive its rollback.
    expect(db.schedule).toBeNull();
  });

  it("keeps the schedule when both writes succeed", async () => {
    const db = fakeDatabase();

    await toggleDigest({
      emailAccountId: "acc-1",
      userId: "user-1",
      enabled: true,
    });

    expect(db.schedule).toMatchObject({ emailAccountId: "acc-1" });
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

  it("reports a rule whose change failed and keeps the others", async () => {
    prisma.rule.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: string };
    }) => ({ id: where.id, actions: [], organizationRuleId: null })) as never);
    // A rule deleted after its lookup fails the insert.
    prisma.action.create.mockImplementation((async ({
      data,
    }: {
      data: { ruleId: string };
    }) => {
      if (data.ruleId === "gone") throw new Error("Foreign key violation");
      return {};
    }) as never);

    const result = await updateDigestItems({
      emailAccountId: "acc-1",
      userId: "user-1",
      logger: createTestLogger(),
      ruleDigestPreferences: { gone: true, kept: true },
    });

    expect(result.rules).toEqual([
      { ruleId: "gone", outcome: "failed" },
      { ruleId: "kept", outcome: "added" },
    ]);
  });
});
