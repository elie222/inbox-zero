import { mapWithConcurrency } from "@/utils/async";
import type {
  Prisma,
  OrganizationRule,
  OrganizationRuleAction,
} from "@/generated/prisma/client";
import { ActionType } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import { isDuplicateError, isNotFoundError } from "@/utils/prisma-helpers";
import type { Logger } from "@/utils/logger";
import type { RuleActionCreateData } from "@/utils/rule/rule";
import { isSendingActionType } from "@/utils/ai/sending-action";
import {
  isOrganizationRuleActionTypeAvailable,
  ORGANIZATION_RULE_ACTION_DISABLED_MESSAGE,
  ORGANIZATION_RULE_ACTION_TYPES,
} from "@/utils/organizations/rule-action-types";

export const RULE_MANAGED_BY_ORGANIZATION_ERROR =
  "This rule is managed by your organization and can't be edited here. Ask an organization admin to change it.";

// Only fields safe to materialize for every member; account-specific ids are resolved at execution.
export const ORGANIZATION_RULE_ACTION_COPY_FIELDS = [
  "type",
  "label",
  "subject",
  "content",
  "to",
  "cc",
  "bcc",
  "url",
  "folderName",
  "delayInMinutes",
  "staticAttachments",
] as const satisfies readonly (keyof OrganizationRuleAction &
  keyof RuleActionCreateData)[];

const COPY_CONCURRENCY = 4;
const MAX_NAME_CONFLICT_RETRIES = 5;

const UNSUPPORTED_ORGANIZATION_ACTION_TYPES: ActionType[] = [
  ActionType.NOTIFY_MESSAGING_CHANNEL,
  ActionType.DRAFT_MESSAGING_CHANNEL,
];

export type OrganizationRuleActionInput = Omit<
  Prisma.OrganizationRuleActionCreateManyOrganizationRuleInput,
  "createdAt" | "updatedAt"
>;

export type OrganizationRuleData = {
  name: string;
  instructions?: string | null;
  enabled?: boolean;
  runOnThreads?: boolean;
  conditionalOperator?: Prisma.OrganizationRuleCreateInput["conditionalOperator"];
  from?: string | null;
  to?: string | null;
  subject?: string | null;
  body?: string | null;
};

export function computeMemberRuleEnabled({
  orgEnabled,
  memberEnabled,
}: {
  orgEnabled: boolean;
  memberEnabled: boolean;
}): boolean {
  return orgEnabled && memberEnabled;
}

export function assertOrganizationRuleActionsSupported(
  actions: { id?: string; type: ActionType }[],
  existingActions: { id: string; type: ActionType }[] = [],
) {
  const messagingAction = actions.find((action) =>
    UNSUPPORTED_ORGANIZATION_ACTION_TYPES.includes(action.type),
  );
  if (messagingAction) {
    throw new SafeError(
      "Messaging channel actions can't be used in organization rules because each member needs their own channel.",
    );
  }

  const supportedActionTypes: readonly ActionType[] =
    ORGANIZATION_RULE_ACTION_TYPES;
  const unsupportedAction = actions.find(
    (action) => !supportedActionTypes.includes(action.type),
  );
  if (unsupportedAction) {
    throw new SafeError(
      "This action type can't be used in organization rules.",
    );
  }

  const actionIds = actions.flatMap((action) => (action.id ? [action.id] : []));
  if (new Set(actionIds).size !== actionIds.length) {
    throw new SafeError("Organization rule action specified more than once.");
  }

  const unknownAction = actions.find(
    (action) =>
      action.id &&
      !existingActions.some((existing) => existing.id === action.id),
  );
  if (unknownAction) {
    throw new SafeError("Organization rule action not found.");
  }

  const disabledAction = actions.find(
    (action) =>
      !isOrganizationRuleActionTypeAvailable(action.type) &&
      !existingActions.some(
        (existing) =>
          existing.id === action.id && existing.type === action.type,
      ),
  );
  if (disabledAction) {
    throw new SafeError(ORGANIZATION_RULE_ACTION_DISABLED_MESSAGE);
  }
}

export async function assertRuleIsNotOrgManaged({
  ruleId,
  emailAccountId,
}: {
  ruleId: string;
  emailAccountId: string;
}) {
  const rule = await prisma.rule.findUnique({
    where: { id_emailAccountId: { id: ruleId, emailAccountId } },
    select: { organizationRuleId: true },
  });
  if (rule?.organizationRuleId) {
    throw new SafeError(RULE_MANAGED_BY_ORGANIZATION_ERROR);
  }
}

export async function createOrganizationRule({
  organizationId,
  data,
  actions,
  logger,
}: {
  organizationId: string;
  data: OrganizationRuleData;
  actions: OrganizationRuleActionInput[];
  logger: Logger;
}) {
  assertOrganizationRuleActionsSupported(actions);

  const organizationRule = await prisma.organizationRule
    .create({
      data: {
        organizationId,
        name: data.name,
        instructions: data.instructions ?? undefined,
        enabled: data.enabled ?? undefined,
        runOnThreads: data.runOnThreads ?? undefined,
        conditionalOperator: data.conditionalOperator ?? undefined,
        from: data.from ?? undefined,
        to: data.to ?? undefined,
        subject: data.subject ?? undefined,
        body: data.body ?? undefined,
        actions: { createMany: { data: actions } },
      },
    })
    .catch(rethrowDuplicateNameError);

  await syncOrganizationRuleToMembers({
    organizationRuleId: organizationRule.id,
    logger,
  });

  return organizationRule;
}

export async function updateOrganizationRule({
  organizationRuleId,
  organizationId,
  data,
  actions,
  logger,
}: {
  organizationRuleId: string;
  organizationId: string;
  data: OrganizationRuleData;
  actions: OrganizationRuleActionInput[];
  logger: Logger;
}) {
  const existing = await prisma.organizationRule.findFirst({
    where: { id: organizationRuleId, organizationId },
    select: { id: true, actions: { select: { id: true, type: true } } },
  });
  if (!existing) throw new SafeError("Organization rule not found");

  assertOrganizationRuleActionsSupported(actions, existing.actions);
  const actionsCreateData = actions.map(withoutOrganizationRuleActionId);

  const organizationRule = await prisma.organizationRule
    .update({
      where: { id: organizationRuleId },
      data: {
        name: data.name,
        instructions: data.instructions ?? null,
        runOnThreads: data.runOnThreads,
        conditionalOperator: data.conditionalOperator ?? undefined,
        from: data.from ?? null,
        to: data.to ?? null,
        subject: data.subject ?? null,
        body: data.body ?? null,
        actions: { deleteMany: {}, createMany: { data: actionsCreateData } },
      },
    })
    .catch(rethrowDuplicateNameError);

  await syncOrganizationRuleToMembers({ organizationRuleId, logger });

  return organizationRule;
}

export async function deleteOrganizationRuleAndMemberCopies({
  organizationRuleId,
  organizationId,
}: {
  organizationRuleId: string;
  organizationId: string;
}) {
  await prisma.organizationRule.deleteMany({
    where: { id: organizationRuleId, organizationId },
  });
}

// Removes the materialized org-rule copies for a member leaving an organization.
// Personal rules (organizationRuleId null) never match the relation filter.
export async function deleteMemberOrganizationRuleCopies({
  emailAccountId,
  organizationId,
}: {
  emailAccountId: string;
  organizationId: string;
}) {
  await prisma.rule.deleteMany({
    where: { emailAccountId, organizationRule: { organizationId } },
  });
}

export async function setOrganizationRuleEnabled({
  organizationRuleId,
  organizationId,
  enabled,
}: {
  organizationRuleId: string;
  organizationId: string;
  enabled: boolean;
}) {
  const updated = await prisma.organizationRule.updateMany({
    where: { id: organizationRuleId, organizationId },
    data: { enabled },
  });
  if (updated.count === 0) throw new SafeError("Organization rule not found");

  // Re-derive each copy's enabled from the new org state and the member's opt-in.
  if (enabled) {
    await prisma.rule.updateMany({
      where: {
        organizationRuleId,
        NOT: { organizationRuleMemberEnabled: false },
      },
      data: { enabled: true },
    });
    await prisma.rule.updateMany({
      where: { organizationRuleId, organizationRuleMemberEnabled: false },
      data: { enabled: false },
    });
  } else {
    await prisma.rule.updateMany({
      where: { organizationRuleId },
      data: { enabled: false },
    });
  }
}

export async function setMemberOrganizationRuleEnabled({
  ruleId,
  emailAccountId,
  enabled,
}: {
  ruleId: string;
  emailAccountId: string;
  enabled: boolean;
}) {
  const rule = await prisma.rule.findUnique({
    where: { id_emailAccountId: { id: ruleId, emailAccountId } },
    select: {
      organizationRuleId: true,
      organizationRule: { select: { enabled: true } },
    },
  });

  if (!rule?.organizationRuleId || !rule.organizationRule) {
    throw new SafeError("This rule is not managed by your organization.");
  }

  await prisma.rule.update({
    where: { id_emailAccountId: { id: ruleId, emailAccountId } },
    data: {
      organizationRuleMemberEnabled: enabled,
      enabled: computeMemberRuleEnabled({
        orgEnabled: rule.organizationRule.enabled,
        memberEnabled: enabled,
      }),
    },
  });
}

export async function syncOrganizationRuleToMembers({
  organizationRuleId,
  logger,
}: {
  organizationRuleId: string;
  logger: Logger;
}) {
  const organizationRule = await prisma.organizationRule.findUnique({
    where: { id: organizationRuleId },
    include: { actions: true },
  });
  if (!organizationRule) throw new SafeError("Organization rule not found");

  const members = await prisma.member.findMany({
    where: { organizationId: organizationRule.organizationId },
    select: { emailAccountId: true },
  });

  const actionsCreateData = mapOrganizationRuleActions(
    organizationRule.actions,
  );

  if (!members.length) return;
  const existing = await prisma.rule.findMany({
    where: {
      organizationRuleId,
      emailAccountId: { in: members.map((member) => member.emailAccountId) },
    },
    select: {
      id: true,
      emailAccountId: true,
      organizationRuleMemberEnabled: true,
    },
  });
  const copies = new Map(existing.map((copy) => [copy.emailAccountId, copy]));
  await mapWithConcurrency(members, COPY_CONCURRENCY, (member) =>
    materializeMemberRuleCopy({
      existing: copies.get(member.emailAccountId),
      organizationRule,
      emailAccountId: member.emailAccountId,
      actionsCreateData,
      logger,
    }),
  );
}

export async function syncOrganizationRulesForNewMember({
  organizationId,
  emailAccountId,
  logger,
}: {
  organizationId: string;
  emailAccountId: string;
  logger: Logger;
}) {
  const organizationRules = await prisma.organizationRule.findMany({
    where: { organizationId },
    include: { actions: true },
  });

  if (!organizationRules.length) return;
  const existing = await prisma.rule.findMany({
    where: {
      emailAccountId,
      organizationRuleId: {
        in: organizationRules.map((organizationRule) => organizationRule.id),
      },
    },
    select: {
      id: true,
      organizationRuleId: true,
      organizationRuleMemberEnabled: true,
    },
  });
  const copies = new Map(
    existing.map((copy) => [copy.organizationRuleId, copy]),
  );
  await mapWithConcurrency(
    organizationRules,
    COPY_CONCURRENCY,
    (organizationRule) =>
      materializeMemberRuleCopy({
        existing: copies.get(organizationRule.id),
        organizationRule,
        emailAccountId,
        actionsCreateData: mapOrganizationRuleActions(organizationRule.actions),
        // Someone who has just joined has not seen these rules yet, so the
        // ones that send their mail elsewhere wait for them to turn them on.
        memberEnabled: !organizationRule.actions.some(
          (action) =>
            isSendingActionType(action.type) ||
            action.type === ActionType.CALL_WEBHOOK,
        ),
        logger,
      }),
  );
}

function rethrowDuplicateNameError(error: unknown): never {
  if (isDuplicateError(error, "name")) {
    throw new SafeError("An organization rule with this name already exists.");
  }
  throw error;
}

function withoutOrganizationRuleActionId({
  id: _id,
  ...action
}: OrganizationRuleActionInput) {
  return action;
}

function mapOrganizationRuleActions(
  actions: OrganizationRuleAction[],
): RuleActionCreateData[] {
  return actions.map((action) => {
    const data: Record<string, unknown> = {};
    for (const field of ORGANIZATION_RULE_ACTION_COPY_FIELDS) {
      const value = action[field];
      if (value !== null && value !== undefined) {
        data[field] = value;
      }
    }
    return data as RuleActionCreateData;
  });
}

async function materializeMemberRuleCopy({
  existing,
  organizationRule,
  emailAccountId,
  actionsCreateData,
  memberEnabled = true,
  logger,
}: {
  existing:
    | { id: string; organizationRuleMemberEnabled: boolean | null }
    | undefined;
  organizationRule: OrganizationRule;
  emailAccountId: string;
  actionsCreateData: RuleActionCreateData[];
  memberEnabled?: boolean;
  logger: Logger;
}) {
  const writeCopy = async (name: string) => {
    const data = {
      name,
      instructions: organizationRule.instructions,
      runOnThreads: organizationRule.runOnThreads,
      conditionalOperator: organizationRule.conditionalOperator,
      from: organizationRule.from,
      to: organizationRule.to,
      subject: organizationRule.subject,
      body: organizationRule.body,
    };
    if (!existing)
      return prisma.rule.create({
        data: {
          ...data,
          enabled: computeMemberRuleEnabled({
            orgEnabled: organizationRule.enabled,
            memberEnabled,
          }),
          organizationRuleMemberEnabled: memberEnabled,
          emailAccountId,
          organizationRuleId: organizationRule.id,
          actions: { createMany: { data: actionsCreateData } },
        },
      });
    const where = {
      id: existing.id,
      emailAccountId,
      organizationRuleId: organizationRule.id,
    };
    const updateData = {
      ...data,
      actions: { deleteMany: {}, createMany: { data: actionsCreateData } },
    };
    try {
      return await prisma.rule.update({
        where: {
          ...where,
          organizationRuleMemberEnabled: existing.organizationRuleMemberEnabled,
        },
        data: {
          ...updateData,
          enabled: computeMemberRuleEnabled({
            orgEnabled: organizationRule.enabled,
            memberEnabled: existing.organizationRuleMemberEnabled ?? true,
          }),
        },
      });
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      // A concurrent toggle invalidated the snapshot. Hold the row lock while applying the live opt-out.
      return prisma.$transaction([
        prisma.rule.update({
          where,
          data: { ...updateData, enabled: organizationRule.enabled },
        }),
        prisma.rule.updateMany({
          where: { ...where, organizationRuleMemberEnabled: false },
          data: { enabled: false },
        }),
      ]);
    }
  };

  for (let attempt = 0; attempt < MAX_NAME_CONFLICT_RETRIES; attempt++) {
    const name =
      attempt === 0
        ? organizationRule.name
        : await availableRuleName({
            emailAccountId,
            desiredName: organizationRule.name,
            excludeOrganizationRuleId: organizationRule.id,
          });
    try {
      await writeCopy(name);
      return;
    } catch (error) {
      // A concurrent sync already materialized this copy.
      if (isDuplicateError(error, ["emailAccountId", "organizationRuleId"])) {
        return;
      }
      if (isDuplicateError(error, "name")) continue;
      throw error;
    }
  }

  // Use a stable suffix as a final fallback after repeated concurrent conflicts.
  logger.warn(
    "Using fallback name for org rule copy after repeated conflicts",
    {
      organizationRuleId: organizationRule.id,
      emailAccountId,
    },
  );
  try {
    await writeCopy(
      await availableRuleName({
        emailAccountId,
        desiredName: `${organizationRule.name} (${organizationRule.id})`,
        excludeOrganizationRuleId: organizationRule.id,
      }),
    );
  } catch (error) {
    if (isDuplicateError(error, ["emailAccountId", "organizationRuleId"])) {
      return;
    }
    throw error;
  }
}

async function availableRuleName({
  emailAccountId,
  desiredName,
  excludeOrganizationRuleId,
}: {
  emailAccountId: string;
  desiredName: string;
  excludeOrganizationRuleId: string;
}): Promise<string> {
  const rules = await prisma.rule.findMany({
    where: {
      emailAccountId,
      name: { startsWith: desiredName },
      NOT: { organizationRuleId: excludeOrganizationRuleId },
    },
    select: { name: true },
  });
  const taken = new Set(rules.map((rule) => rule.name));
  if (!taken.has(desiredName)) return desiredName;

  let suffix = 2;
  while (taken.has(`${desiredName} (${suffix})`)) suffix++;
  return `${desiredName} (${suffix})`;
}
