import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { withSnoozeMutationLease } from "./mutation-lease";

vi.mock("@/utils/prisma");

// The tagged-template values: the expiry written, then the id and the
// expiry the row must still hold.
function leaseValues(call: unknown[]) {
  return call.slice(1);
}

describe("withSnoozeMutationLease", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("extends a lease it still holds and releases the extended one", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-17T20:00:00Z") });
    prisma.$executeRaw.mockResolvedValue(1);

    const renewed = await withSnoozeMutationLease(
      "account-1",
      async (lease) => {
        vi.setSystemTime(new Date("2026-12-17T20:10:00Z"));
        return lease.renew();
      },
    );

    expect(renewed).toBe(true);
    const [claim, renew, release] = prisma.$executeRaw.mock.calls;
    const claimedUntil = leaseValues(claim!)[0] as Date;
    const [renewedUntil, , heldUntil] = leaseValues(renew!) as [
      Date,
      string,
      Date,
    ];
    expect(heldUntil).toEqual(claimedUntil);
    expect(renewedUntil.getTime()).toBeGreaterThan(claimedUntil.getTime());
    expect(leaseValues(release!)).toEqual(["account-1", renewedUntil]);
  });

  it("reports a lease another holder took after it expired", async () => {
    prisma.$executeRaw
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0)
      .mockResolvedValue(0);

    const renewed = await withSnoozeMutationLease("account-1", (lease) =>
      lease.renew(),
    );

    expect(renewed).toBe(false);
  });

  it("runs nothing while another holder has the lease", async () => {
    prisma.$executeRaw.mockResolvedValue(0);
    const run = vi.fn();

    await expect(withSnoozeMutationLease("account-1", run)).resolves.toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});
