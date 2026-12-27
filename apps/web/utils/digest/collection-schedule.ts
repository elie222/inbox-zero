import prisma from "@/utils/prisma";
import pRetry from "p-retry";

export function getDigestCollectionSchedule(emailAccountId: string) {
  // Internal HTTP delivery has no queue redelivery. Retry only the read,
  // before either dispatch or summary reservation can have side effects.
  return pRetry(
    async () =>
      prisma.schedule.findUnique({
        where: { emailAccountId, nextOccurrenceAt: { not: null } },
        select: { id: true, createdAt: true },
      }),
    { retries: 2, minTimeout: 100, factor: 2 },
  );
}
