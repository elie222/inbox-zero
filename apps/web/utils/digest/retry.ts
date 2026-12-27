import { unfinishedImmediateActionFilter } from "@/utils/ai/choose-rule/rule-claim";
import { Prisma } from "@/generated/prisma/client";
import { ActionType, ExecutedActionStatus } from "@/generated/prisma/enums";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const lookupFailure = {
  type: ActionType.DIGEST,
  executionStatus: ExecutedActionStatus.FAILED,
  executionError: { path: ["code"], equals: "DIGEST_SCHEDULE_LOOKUP_FAILED" },
} satisfies Prisma.ExecutedActionWhereInput;

export async function claimDigestRetry(actionId: string, logger: Logger) {
  try {
    // Another retry can complete between reading the rule and claiming it.
    const claim = await prisma.executedAction.updateMany({
      where: { id: actionId, ...lookupFailure, executionStartedAt: null },
      data: { executionStartedAt: new Date() },
    });
    if (claim.count) return "claimed";
    const current = await prisma.executedAction.findUnique({
      where: { id: actionId },
      select: { executionStatus: true },
    });
    if (
      current?.executionStatus === ExecutedActionStatus.SUCCEEDED ||
      current?.executionStatus === ExecutedActionStatus.SKIPPED
    )
      return "completed";
  } catch (error) {
    logger.error("Failed to claim digest retry", { error, actionId });
  }
  return "unavailable";
}

// Receipt proves the handoff even when the producer lost its success write.
// Match only the original claim so a later outcome cannot be overwritten.
export async function acknowledgeDigestRetry(
  actionId: string,
  executionStartedAt: Date,
) {
  const [recovered] = await prisma.executedAction.updateManyAndReturn({
    where: { id: actionId, ...lookupFailure, executionStartedAt },
    select: { executedRuleId: true },
    data: {
      executionStatus: ExecutedActionStatus.SUCCEEDED,
      executionError: Prisma.DbNull,
      executedAt: new Date(),
    },
  });
  if (!recovered) return;

  await prisma.executedRule.updateMany({
    where: {
      id: recovered.executedRuleId,
      status: "ERROR",
      actionItems: { none: unfinishedImmediateActionFilter },
      scheduledActions: {
        none: { status: { in: ["FAILED", "PENDING", "EXECUTING"] } },
      },
    },
    data: { status: "APPLIED" },
  });
}
