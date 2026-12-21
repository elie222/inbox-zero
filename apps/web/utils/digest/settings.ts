import prisma from "@/utils/prisma";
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

const DIGEST_CHANGED_MESSAGE =
  "The digest was turned off or changed while this ran. Read its settings again and retry.";

export async function saveDigestSchedule({
  emailAccountId,
  userId,
  input,
  expectedScheduleId,
}: {
  emailAccountId: string;
  userId: string;
  input: SaveDigestScheduleBody;
  /** Change only this schedule, never create one: a digest turned off since
   * the caller read it stays off. */
  expectedScheduleId?: string;
}) {
  await assertCanUseDigests(userId);
  assertDeliverableSchedule(input);

  const data = scheduleData(input);

  if (expectedScheduleId) {
    const { count } = await prisma.schedule.updateMany({
      where: { id: expectedScheduleId, emailAccountId },
      data,
    });
    if (!count) throw new SafeError(DIGEST_CHANGED_MESSAGE);
    return {
      success: true,
      nextOccurrenceAt: data.nextOccurrenceAt?.toISOString() ?? null,
    };
  }

  const schedule = await prisma.schedule.upsert({
    where: { emailAccountId },
    create: { emailAccountId, ...data },
    update: data,
  });

  return {
    success: true,
    nextOccurrenceAt: schedule.nextOccurrenceAt?.toISOString() ?? null,
  };
}

/** Moves a digest that is on to a new time of day, keeping the day of its
 * next digest. Saving the whole schedule would start its interval again
 * today, so a digest every 14 days could skip a week. A next digest moved to
 * a time already past goes out on the next run. */
export async function moveDigestTimeOfDay({
  emailAccountId,
  userId,
  timeOfDay,
  expectedScheduleId,
}: {
  emailAccountId: string;
  userId: string;
  timeOfDay: Date;
  expectedScheduleId: string;
}) {
  await assertCanUseDigests(userId);
  const current = await prisma.schedule.findFirst({
    where: { id: expectedScheduleId, emailAccountId },
    select: {
      intervalDays: true,
      daysOfWeek: true,
      occurrences: true,
      nextOccurrenceAt: true,
    },
  });
  if (!current) throw new SafeError(DIGEST_CHANGED_MESSAGE);

  const nextOccurrenceAt = current.nextOccurrenceAt
    ? new Date(current.nextOccurrenceAt)
    : calculateNextScheduleDate({ ...current, timeOfDay });
  // The scheduler applies a time of day the same way.
  nextOccurrenceAt?.setHours(
    timeOfDay.getHours(),
    timeOfDay.getMinutes(),
    0,
    0,
  );

  // A digest sent, rescheduled or turned off since the read is left alone.
  const { count } = await prisma.schedule.updateMany({
    where: {
      id: expectedScheduleId,
      emailAccountId,
      nextOccurrenceAt: current.nextOccurrenceAt,
    },
    data: { timeOfDay, nextOccurrenceAt },
  });
  if (!count) throw new SafeError(DIGEST_CHANGED_MESSAGE);

  return {
    success: true,
    nextOccurrenceAt: nextOccurrenceAt?.toISOString() ?? null,
  };
}

function assertDeliverableSchedule({
  intervalDays,
  daysOfWeek,
  occurrences,
}: SaveDigestScheduleBody) {
  // With neither pattern no next date can be computed, so the digest would
  // look switched on and never be sent.
  if (!intervalDays && !daysOfWeek)
    throw new SafeError("Choose days of the week or an interval in days.");
  if (occurrences && occurrences > MAX_DIGEST_OCCURRENCES)
    throw new SafeError(
      `A digest can be sent at most ${MAX_DIGEST_OCCURRENCES} times per interval.`,
    );
  // The scheduler places each digest of an interval on its own day at the
  // same time, and a weekday pattern sends once per chosen day, so more would
  // fall on the same moment and arrive as one. It also rounds the spacing down
  // to whole days, so 2 per 7 days would arrive every 3 days. An interval with
  // weekdays starts on one of them, which would bunch its digests together.
  if (
    occurrences &&
    occurrences > 1 &&
    (!intervalDays ||
      daysOfWeek ||
      occurrences > intervalDays ||
      intervalDays % occurrences !== 0)
  )
    throw new SafeError(
      "A digest is sent at most once a day, on evenly spaced days: occurrences must divide intervalDays, and must be 1 for a weekday schedule.",
    );
}

function scheduleData(input: SaveDigestScheduleBody) {
  const { intervalDays, daysOfWeek, timeOfDay, occurrences } = input;
  return {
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
      try {
        return await updateDigestRule({
          ruleId,
          enabled,
          emailAccountId,
          logger,
        });
      } catch (error) {
        // The other rules' changes are kept, so the caller learns which one
        // to retry instead of one error for the whole request.
        logger.error("Failed to update digest rule", { ruleId, error });
        return { ruleId, outcome: "failed" };
      }
    },
  );

  return { success: true, rules: await Promise.all(promises) };
}

type DigestRuleOutcome = {
  ruleId: string;
  /** skipped: not a rule of this mailbox, or one its organization manages.
   * failed: the change could not be saved, for example because the rule was
   * deleted meanwhile. */
  outcome: "added" | "removed" | "unchanged" | "skipped" | "failed";
};

export async function toggleDigest({
  emailAccountId,
  userId,
  enabled,
  timeOfDay,
  schedule,
}: ToggleDigestBody & {
  emailAccountId: string;
  userId: string;
  /** The schedule to turn the digest on with, in place of a daily one. */
  schedule?: SaveDigestScheduleBody;
}) {
  if (enabled) {
    await assertCanUseDigests(userId);

    const input = schedule ?? {
      intervalDays: 1,
      occurrences: 1,
      daysOfWeek: 127,
      timeOfDay: timeOfDay ?? createCanonicalTimeOfDay(9, 0),
    };
    assertDeliverableSchedule(input);
    const data = scheduleData(input);

    const newsletterRule = await prisma.rule.findFirst({
      where: { emailAccountId, systemType: SystemType.NEWSLETTER },
      select: { id: true, actions: { select: { type: true } } },
    });
    const addNewsletterDigest =
      newsletterRule &&
      !newsletterRule.actions.some((a) => a.type === ActionType.DIGEST);

    // The schedule and the newsletter rule's digest action are saved
    // together: a schedule saved alone would read as a digest that is on, and
    // turning it on again would then skip the newsletter rule.
    const [saved] = await prisma.$transaction([
      prisma.schedule.upsert({
        where: { emailAccountId },
        create: { emailAccountId, ...data },
        // A digest already on keeps its schedule unless one is given.
        update: schedule ? data : {},
      }),
      ...(addNewsletterDigest
        ? [
            prisma.action.create({
              data: addActionOwnershipToInput(
                {
                  ruleId: newsletterRule.id,
                  type: ActionType.DIGEST,
                },
                emailAccountId,
              ),
            }),
          ]
        : []),
    ]);

    return {
      success: true,
      nextOccurrenceAt: saved.nextOccurrenceAt?.toISOString() ?? null,
    };
  }

  await prisma.schedule.deleteMany({
    where: { emailAccountId },
  });

  return { success: true };
}

async function updateDigestRule({
  ruleId,
  enabled,
  emailAccountId,
  logger,
}: {
  ruleId: string;
  enabled: boolean;
  emailAccountId: string;
  logger: Logger;
}): Promise<DigestRuleOutcome> {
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
}
