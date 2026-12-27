import prisma from "@/utils/prisma";
import { withPrismaRetry } from "@/utils/prisma-retry";

export function getDigestCollectionSchedule(emailAccountId: string) {
  return withPrismaRetry(() =>
    prisma.schedule.findUnique({
      where: { emailAccountId, nextOccurrenceAt: { not: null } },
      select: { id: true, createdAt: true },
    }),
  );
}
