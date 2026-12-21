import { beforeEach, describe, expect, it, vi } from "vitest";
import { SnoozeMode, SnoozedThreadStatus } from "@/generated/prisma/enums";
import prisma from "@/utils/__mocks__/prisma";
import { listSnoozedThreads } from "./list";

vi.mock("@/utils/prisma");

describe("listSnoozedThreads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns each reminder's mode and no date for Someday", async () => {
    prisma.snoozedThread.findMany.mockResolvedValue([
      {
        id: "dated",
        threadId: "t1",
        scheduledFor: new Date("2026-08-16T09:00:00.000Z"),
        status: SnoozedThreadStatus.PENDING,
        mode: SnoozeMode.IF_NO_REPLY,
      },
      {
        id: "someday",
        threadId: "t2",
        scheduledFor: null,
        status: SnoozedThreadStatus.PENDING,
        mode: SnoozeMode.SOMEDAY,
      },
    ] as never);

    await expect(listSnoozedThreads("account")).resolves.toEqual({
      threads: [
        {
          id: "dated",
          threadId: "t1",
          scheduledFor: "2026-08-16T09:00:00.000Z",
          status: SnoozedThreadStatus.PENDING,
          mode: "if_no_reply",
        },
        {
          id: "someday",
          threadId: "t2",
          scheduledFor: null,
          status: SnoozedThreadStatus.PENDING,
          mode: "someday",
        },
      ],
    });
    expect(prisma.snoozedThread.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [
          { scheduledFor: { sort: "asc", nulls: "last" } },
          { createdAt: "desc" },
          { id: "asc" },
        ],
      }),
    );
  });
});
