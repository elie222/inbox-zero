import type { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/prisma";

export function lockMailSplits(
  emailAccountId: string,
  client: Pick<Prisma.TransactionClient, "$queryRaw"> = prisma,
) {
  return client.$queryRaw`
    SELECT true AS locked
    FROM (
      SELECT pg_advisory_xact_lock(742931, hashtext(${emailAccountId}))
    ) lock
  `;
}
