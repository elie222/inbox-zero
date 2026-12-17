import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import { SNOOZE_EXECUTION_LEASE_MS } from "@/utils/snooze/scheduler";

const logger = createScopedLogger("snooze/mutation-lease");

export type SnoozeMutationLease = {
  /**
   * Extends the lease if this holder still has it. A long batch calls this
   * before each provider write, and stops when it returns false: another
   * holder took the lease after it expired.
   */
  renew: () => Promise<boolean>;
};

export async function withSnoozeMutationLease<T>(
  emailAccountId: string,
  run: (lease: SnoozeMutationLease) => Promise<T>,
): Promise<T | null> {
  const now = new Date();
  let leaseUntil = new Date(now.getTime() + SNOOZE_EXECUTION_LEASE_MS);
  // A rollback may touch messages that moved to another conversation, so the
  // competing-snooze check and provider write share a mailbox-wide lease.
  const claimed = await prisma.$executeRaw`
    UPDATE "EmailAccount" SET "snoozeMutationLeaseUntil" = ${leaseUntil}
    WHERE "id" = ${emailAccountId}
      AND ("snoozeMutationLeaseUntil" IS NULL OR "snoozeMutationLeaseUntil" <= ${now})
  `;
  if (!claimed) return null;

  // The stored expiry is the holder's token: another holder writes its own,
  // and a release clears it, so a mismatch means this holder lost the lease.
  const renew = async () => {
    const renewedUntil = new Date(Date.now() + SNOOZE_EXECUTION_LEASE_MS);
    const renewed = await prisma.$executeRaw`
      UPDATE "EmailAccount" SET "snoozeMutationLeaseUntil" = ${renewedUntil}
      WHERE "id" = ${emailAccountId} AND "snoozeMutationLeaseUntil" = ${leaseUntil}
    `;
    if (!renewed) return false;
    leaseUntil = renewedUntil;
    return true;
  };

  try {
    return await run({ renew });
  } finally {
    try {
      await prisma.$executeRaw`
        UPDATE "EmailAccount" SET "snoozeMutationLeaseUntil" = NULL
        WHERE "id" = ${emailAccountId} AND "snoozeMutationLeaseUntil" = ${leaseUntil}
      `;
    } catch (error) {
      logger.warn("Failed to release the snooze mutation lease", {
        emailAccountId,
        error,
      });
    }
  }
}
