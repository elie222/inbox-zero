import prisma from "@/utils/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { ActionType, SystemType } from "@/generated/prisma/enums";
import {
  MAX_DIGEST_OCCURRENCES,
  type SaveDigestScheduleBody,
  type ToggleDigestBody,
  type UpdateDigestItemsBody,
} from "@/utils/actions/settings.validation";
import type { Logger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
import { assertCanUseDigests } from "@/utils/premium/server";
import { addActionOwnershipToInput } from "@/utils/rule/rule";
import {
  calculateNextScheduleDate,
  createCanonicalTimeOfDay,
} from "@/utils/schedule";

// Shared by the digest settings server actions and the MCP settings tools.

export async function saveDigestSchedule({
  emailAccountId,
  userId,
  input,
}: {
  emailAccountId: string;
  userId: string;
  input: SaveDigestScheduleBody;
}) {
  await assertCanUseDigests(userId);

  const { intervalDays, daysOfWeek, timeOfDay, occurrences } = input;
  // With neither pattern no next date can be computed, so the digest would
  // look switched on and never be sent.
  if (!intervalDays && !daysOfWeek)
    throw new SafeError("Choose days of the week or an interval in days.");
  if (occurrences && occurrences > MAX_DIGEST_OCCURRENCES)
    throw new SafeError(
      `A digest can be sent at most ${MAX_DIGEST_OCCURRENCES} times per interval.`,
    );

  const create: Prisma.ScheduleUpsertArgs["create"] = {
    emailAccountId,
    intervalDays,
    daysOfWeek,
    timeOfDay,
    occurrences,
    lastOccurrenceAt: new Date(),
    nextOccurrenceAt: calculateNextScheduleDate({
      ...input,
      lastOccurrenceAt: null,
    }),
  };

  const { emailAccountId: _emailAccountId, ...update } = create;

  const schedule = await prisma.schedule.upsert({
    where: { emailAccountId },
    create,
    update,
  });

  return {
    success: true,
    nextOccurrenceAt: schedule.nextOccurrenceAt?.toISOString() ?? null,
  };
}

export async function updateDigestItems({
  emailAccountId,
  userId,
  logger,
  ruleDigestPreferences,
}: UpdateDigestItemsBody & {
  emailAccountId: string;
  userId: string;
  logger: Logger;
}) {
  if (Object.values(ruleDigestPreferences).some(Boolean)) {
    await assertCanUseDigests(userId);
  }

  const promises = Object.entries(ruleDigestPreferences).map(
    async ([ruleId, enabled]): Promise<DigestRuleOutcome> => {
      // Verify the rule belongs to this email account
      const rule = await prisma.rule.findUnique({
        where: {
          id: ruleId,
          emailAccountId,
        },
        select: { id: true, actions: true, organizationRuleId: true },
      });

      // One outcome for both, so a caller learns nothing about rules of
      // other mailboxes.
      if (!rule) {
        logger.error("Rule not found", { ruleId });
        return { ruleId, outcome: "skipped" };
      }

      if (rule.organizationRuleId) return { ruleId, outcome: "skipped" };

      const hasDigestAction = rule.actions.some(
        (action) => action.type === ActionType.DIGEST,
      );

      if (enabled && !hasDigestAction) {
        // Add DIGEST action
        await prisma.action.create({
          data: addActionOwnershipToInput(
            {
              ruleId: rule.id,
              type: ActionType.DIGEST,
            },
            emailAccountId,
          ),
        });
        return { ruleId, outcome: "added" };
      }
      if (!enabled && hasDigestAction) {
        // Remove DIGEST action
        await prisma.action.deleteMany({
          where: {
            ruleId: rule.id,
            type: ActionType.DIGEST,
          },
        });
        return { ruleId, outcome: "removed" };
      }
      return { ruleId, outcome: "unchanged" };
    },
  );

  return { success: true, rules: await Promise.all(promises) };
}

type DigestRuleOutcome = {
  ruleId: string;
  /** skipped: not a rule of this mailbox, or one its organization manages. */
  outcome: "added" | "removed" | "unchanged" | "skipped";
};

export async function toggleDigest({
  emailAccountId,
  userId,
  enabled,
  timeOfDay,
}: ToggleDigestBody & { emailAccountId: string; userId: string }) {
  if (enabled) {
    await assertCanUseDigests(userId);

    const defaultSchedule = {
      intervalDays: 1,
      occurrences: 1,
      daysOfWeek: 127,
      timeOfDay: timeOfDay ?? createCanonicalTimeOfDay(9, 0),
    };

    await prisma.schedule.upsert({
      where: { emailAccountId },
      create: {
        emailAccountId,
        ...defaultSchedule,
        lastOccurrenceAt: new Date(),
        nextOccurrenceAt: calculateNextScheduleDate({
          ...defaultSchedule,
          lastOccurrenceAt: null,
        }),
      },
      update: {},
    });

    const newsletterRule = await prisma.rule.findFirst({
      where: { emailAccountId, systemType: SystemType.NEWSLETTER },
      include: { actions: true },
    });

    if (
      newsletterRule &&
      !newsletterRule.actions.some((a) => a.type === ActionType.DIGEST)
    ) {
      await prisma.action.create({
        data: addActionOwnershipToInput(
          {
            ruleId: newsletterRule.id,
            type: ActionType.DIGEST,
          },
          emailAccountId,
        ),
      });
    }
  } else {
    await prisma.schedule.deleteMany({
      where: { emailAccountId },
    });
  }

  return { success: true };
}
