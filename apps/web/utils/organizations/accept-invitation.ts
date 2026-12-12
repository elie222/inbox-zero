import { randomUUID } from "node:crypto";
import { env } from "@/env";
import type { Invitation } from "@/generated/prisma/client";
import { recordAdditionalWrite } from "@/utils/audit/prisma-extension";
import { SafeError } from "@/utils/error";
import prisma from "@/utils/prisma";

export async function acceptOrganizationInvitation({
  userId,
  emailAccountId,
  invitation,
}: {
  userId: string;
  emailAccountId: string;
  invitation: Pick<Invitation, "id" | "role" | "organizationId" | "email">;
}) {
  const startedAt = Date.now();
  // Lock both records before checking the database clock. A rename, transfer
  // or cancellation while waiting must invalidate the original authorization.
  const [result] = await prisma.$queryRaw<{ created: boolean }[]>`
    WITH recipient AS MATERIALIZED (
      SELECT i.id, i."expiresAt"
      FROM "invitation" i
      JOIN "EmailAccount" a ON a.id = ${emailAccountId}
      WHERE i.id = ${invitation.id}
        AND i."organizationId" = ${invitation.organizationId}
        AND i.email = ${invitation.email}
        AND i.role IS NOT DISTINCT FROM ${invitation.role}
        AND i.status = 'pending'
        AND a."userId" = ${userId}
        AND lower(a.email) = lower(${invitation.email.trim()})
      FOR UPDATE OF i, a
    ), accepted AS (
      UPDATE "invitation" i SET status = 'accepted'
      FROM recipient r
      WHERE i.id = r.id AND r."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      RETURNING i."organizationId", i.role
    ), joined AS (
      INSERT INTO "Member" (id, "organizationId", "emailAccountId", role, "allowOrgAdminAnalytics", "updatedAt")
      SELECT ${randomUUID()}, "organizationId", ${emailAccountId}, COALESCE(role, 'member'),
             ${env.AUTO_ENABLE_ORG_ANALYTICS}, CURRENT_TIMESTAMP
      FROM accepted
      ON CONFLICT ("organizationId", "emailAccountId") DO NOTHING
      RETURNING id
    )
    SELECT EXISTS (SELECT FROM joined) AS created FROM accepted
  `;
  if (!result) throw new SafeError("This invitation is no longer valid.", 400);
  recordAdditionalWrite("Invitation", "update", startedAt);
  if (result.created) recordAdditionalWrite("Member", "create", startedAt);
  return result;
}
