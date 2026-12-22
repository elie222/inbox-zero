import type { Prisma } from "@/generated/prisma/client";
import {
  ActionType,
  ExecutedActionStatus,
  ExecutedRuleStatus,
  type SystemType,
} from "@/generated/prisma/enums";
import { extractEmailAddress } from "@/utils/email";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { recordLabelRemovalLearning } from "@/utils/rule/record-label-removal-learning";
import type { ParsedMessage } from "@/utils/types";

const SUCCESSFUL_LABEL_OR_FOLDER_ACTION = {
  executionStatus: ExecutedActionStatus.SUCCEEDED,
  OR: [
    {
      type: ActionType.LABEL,
      OR: [{ labelId: { not: null } }, { label: { not: null } }],
    },
    {
      type: ActionType.MOVE_FOLDER,
      folderId: { not: null },
    },
  ],
} satisfies Prisma.ExecutedActionWhereInput;

export async function learnFromOutlookLabelRemoval({
  message,
  emailAccountId,
  logger,
}: {
  message: ParsedMessage;
  emailAccountId: string;
  logger: Logger;
}) {
  const sender = extractEmailAddress(message.headers.from);
  if (!sender || !message.threadId) return;

  const hasCurrentLabels = Array.isArray(message.labelIds);
  const currentLabels = new Set(message.labelIds || []);
  const currentFolderId = message.parentFolderId;

  const executedRules = await prisma.executedRule.findMany({
    where: {
      emailAccountId,
      messageId: message.id,
      threadId: message.threadId,
      status: ExecutedRuleStatus.APPLIED,
      actionItems: {
        some: SUCCESSFUL_LABEL_OR_FOLDER_ACTION,
      },
    },
    select: {
      rule: {
        select: {
          id: true,
          systemType: true,
          actions: {
            where: { type: ActionType.MOVE_FOLDER },
            select: { folderId: true },
          },
        },
      },
      actionItems: {
        where: SUCCESSFUL_LABEL_OR_FOLDER_ACTION,
        select: {
          type: true,
          labelId: true,
          label: true,
          folderId: true,
        },
      },
    },
  });

  const resolvedLabelIdsByRuleAndName = await getResolvedLabelIdsByRuleAndName(
    executedRules,
    emailAccountId,
  );

  const removedRules = new Map<
    string,
    {
      systemType: SystemType | null | undefined;
    }
  >();

  for (const executedRule of executedRules) {
    const ruleId = executedRule.rule?.id;
    if (!ruleId) continue;

    const hasRemovedLabel = executedRule.actionItems.some((action) => {
      if (action.type === ActionType.MOVE_FOLDER) {
        if (!action.folderId || !currentFolderId) return false;
        // A folder the rule no longer uses says nothing about the rule. After a
        // mailbox migration the recorded folder no longer exists at all.
        const isCurrentDestination = executedRule.rule?.actions.some(
          ({ folderId }) => folderId === action.folderId,
        );
        if (!isCurrentDestination) return false;
        return action.folderId !== currentFolderId;
      }

      if (!hasCurrentLabels) return false;

      const resolvedLabelIds = resolveActionLabelIds({
        action,
        ruleId,
        resolvedLabelIdsByRuleAndName,
      });

      // Without a stable ID for this action label we cannot tell if the label
      // was removed or if message labels are represented as IDs.
      if (resolvedLabelIds.length === 0) return false;

      const hasMatchingLabelId = resolvedLabelIds.some((labelId) =>
        currentLabels.has(labelId),
      );
      const hasMatchingLabelName =
        !!action.label && currentLabels.has(action.label);

      return !hasMatchingLabelId && !hasMatchingLabelName;
    });

    if (hasRemovedLabel) {
      removedRules.set(ruleId, {
        systemType: executedRule.rule?.systemType,
      });
    }
  }

  if (removedRules.size === 0) return;

  for (const [ruleId, { systemType }] of removedRules) {
    await recordLabelRemovalLearning({
      sender,
      ruleId,
      systemType,
      messageId: message.id,
      threadId: message.threadId,
      emailAccountId,
      logger,
    });
  }
}

async function getResolvedLabelIdsByRuleAndName(
  executedRules: Array<{
    rule: { id: string; systemType: SystemType | null } | null;
    actionItems: Array<{
      type: ActionType;
      labelId: string | null;
      label: string | null;
      folderId: string | null;
    }>;
  }>,
  emailAccountId: string,
) {
  const ruleIds = new Set<string>();
  const unresolvedLabelNames = new Set<string>();

  for (const executedRule of executedRules) {
    const ruleId = executedRule.rule?.id;
    if (!ruleId) continue;
    ruleIds.add(ruleId);

    for (const action of executedRule.actionItems) {
      if (action.type === ActionType.LABEL && !action.labelId && action.label) {
        unresolvedLabelNames.add(action.label);
      }
    }
  }

  if (ruleIds.size === 0 || unresolvedLabelNames.size === 0) {
    return new Map<string, Map<string, Set<string>>>();
  }

  const actions = await prisma.action.findMany({
    where: {
      rule: { emailAccountId },
      ruleId: { in: [...ruleIds] },
      type: ActionType.LABEL,
      label: { in: [...unresolvedLabelNames] },
      labelId: { not: null },
    },
    select: {
      ruleId: true,
      label: true,
      labelId: true,
    },
  });

  const resolvedLabelIdsByRuleAndName = new Map<
    string,
    Map<string, Set<string>>
  >();

  for (const action of actions) {
    if (!action.label || !action.labelId) continue;

    const labelsByName =
      resolvedLabelIdsByRuleAndName.get(action.ruleId) || new Map();
    const labelIds = labelsByName.get(action.label) || new Set();
    labelIds.add(action.labelId);

    labelsByName.set(action.label, labelIds);
    resolvedLabelIdsByRuleAndName.set(action.ruleId, labelsByName);
  }

  return resolvedLabelIdsByRuleAndName;
}

function resolveActionLabelIds({
  action,
  ruleId,
  resolvedLabelIdsByRuleAndName,
}: {
  action: {
    type: ActionType;
    labelId: string | null;
    label: string | null;
    folderId: string | null;
  };
  ruleId: string;
  resolvedLabelIdsByRuleAndName: Map<string, Map<string, Set<string>>>;
}) {
  const resolvedLabelIds = new Set<string>();

  if (action.labelId) {
    resolvedLabelIds.add(action.labelId);
  }

  if (action.label) {
    const labelIds =
      resolvedLabelIdsByRuleAndName.get(ruleId)?.get(action.label) || new Set();
    for (const labelId of labelIds) {
      resolvedLabelIds.add(labelId);
    }
  }

  return [...resolvedLabelIds];
}
