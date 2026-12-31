import { z } from "zod";
import type { Logger } from "@/utils/logger";
import type {
  createRuleSchema,
  CreateOrUpdateRuleSchema,
  RuleActionFields,
} from "@/utils/ai/rule/create-rule-schema";
import { posthogCaptureEvent } from "@/utils/posthog";
import { RULE_MANAGED_BY_ORGANIZATION_ERROR } from "@/utils/organizations/rules";
import { hideToolErrorFromUser } from "../../tool-error-visibility";
import {
  type AssistantRuleSnapshot,
  buildRuleReadState,
  loadAssistantRuleSnapshot,
  type RuleReadState,
} from "../../chat-rule-state";

export const emptyInputSchema = z.object({});

export type RunSerializedRuleOperation = <T>(
  operation: () => Promise<T>,
) => Promise<T>;

export function createRuleOperationSerializer(): RunSerializedRuleOperation {
  let queue = Promise.resolve();

  return async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = queue;
    let release!: () => void;
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };
}

// Must exceed the web chat turn tool budget (12 min) so long multi-step turns
// don't hit false staleness errors; live DB revision and updatedAt checks still
// catch genuine external rule edits immediately.
const RULE_READ_FRESHNESS_WINDOW_MS = 15 * 60 * 1000;
const RULE_NOT_FOUND_ERROR =
  "Rule not found. Try listing the rules again. The user may have made changes since you last checked.";

type RuleActionFieldValues = RuleActionFields;

const providerRuleActionFieldBuilders: Record<
  string,
  (fields: RuleActionFieldValues) => RuleActionFieldValues
> = {
  microsoft: (fields) => ({
    folderName: fields.folderName ?? null,
  }),
};

export function buildProviderRuleActionFields({
  provider,
  fields,
}: {
  provider: string;
  fields: RuleActionFieldValues;
}): RuleActionFieldValues {
  return {
    ...fields,
    content: fields.content ?? null,
    to: fields.to ?? null,
    subject: fields.subject ?? null,
    label: fields.label ?? null,
    webhookUrl: fields.webhookUrl ?? null,
    cc: fields.cc ?? null,
    bcc: fields.bcc ?? null,
    ...(providerRuleActionFieldBuilders[provider]?.(fields) ?? {}),
  };
}

export function buildCreateRuleSchemaFromChatToolInput(
  input: z.infer<ReturnType<typeof createRuleSchema>>,
  provider: string,
): CreateOrUpdateRuleSchema {
  return {
    name: input.name,
    condition: input.condition,
    actions: input.actions.map((action) => ({
      type: action.type,
      fields: action.fields
        ? buildProviderRuleActionFields({ provider, fields: action.fields })
        : null,
      delayInMinutes: action.delayInMinutes ?? null,
    })),
  };
}

export type ChatCreateRuleToolInvocation = Parameters<
  typeof buildCreateRuleSchemaFromChatToolInput
>[0];

export async function trackRuleToolCall({
  tool,
  email,
  logger,
}: {
  tool: string;
  email: string;
  logger: Logger;
}) {
  logger.info("Tracking tool call", { tool, email });
  return posthogCaptureEvent(email, "AI Assistant Chat Tool Call", { tool });
}

export async function loadRuleSnapshotAfterWrite({
  emailAccountId,
  logger,
  getRuleReadState,
  setRuleReadState,
  onRulesStateExposed,
  expectedMutatedRuleNames,
}: {
  emailAccountId: string;
  logger: Logger;
  getRuleReadState?: () => RuleReadState | null;
  setRuleReadState?: (state: RuleReadState) => void;
  onRulesStateExposed?: (rulesRevision: number) => void;
  expectedMutatedRuleNames?: string[];
}): Promise<AssistantRuleSnapshot | null> {
  try {
    const snapshot = await loadAssistantRuleSnapshot({ emailAccountId });
    const previousState = getRuleReadState?.() ?? null;

    if (
      previousState &&
      expectedMutatedRuleNames &&
      hasUnexpectedRuleChanges({
        previousState,
        snapshot,
        expectedMutatedRuleNames,
      })
    ) {
      return snapshot;
    }

    setRuleReadState?.(buildRuleReadState(snapshot));
    onRulesStateExposed?.(snapshot.rulesRevision);
    return snapshot;
  } catch (error) {
    logger.warn("Failed to refresh rule read state after rule write", {
      error,
    });
    return null;
  }
}

function hasUnexpectedRuleChanges({
  previousState,
  snapshot,
  expectedMutatedRuleNames,
}: {
  previousState: RuleReadState;
  snapshot: AssistantRuleSnapshot;
  expectedMutatedRuleNames: string[];
}) {
  const allowed = new Set(expectedMutatedRuleNames);
  if (snapshot.rules.length !== previousState.ruleUpdatedAtByName.size) {
    return true;
  }

  for (const rule of snapshot.rules) {
    if (allowed.has(rule.name)) continue;
    if (previousState.ruleUpdatedAtByName.get(rule.name) !== rule.updatedAt) {
      return true;
    }
  }

  return false;
}

export function validateRuleWasReadRecently({
  ruleName,
  getRuleReadState,
  currentRulesRevision,
  currentRuleUpdatedAt,
}: {
  ruleName: string;
  getRuleReadState?: () => RuleReadState | null;
  currentRulesRevision?: number;
  currentRuleUpdatedAt?: Date;
}) {
  const ruleReadState = getRuleReadState?.() || null;

  if (!ruleReadState) {
    return "No rule was changed. Call getUserRulesAndSettings immediately before updating this rule.";
  }

  if (Date.now() - ruleReadState.readAt > RULE_READ_FRESHNESS_WINDOW_MS) {
    return "No rule was changed. Rules may be stale. Call getUserRulesAndSettings again immediately before updating the rule.";
  }

  if (
    currentRulesRevision !== undefined &&
    ruleReadState.rulesRevision !== currentRulesRevision
  ) {
    return "No rule was changed. Rule state changed since the last read. Call getUserRulesAndSettings again, then apply the update.";
  }

  if (!currentRuleUpdatedAt) return null;

  const lastReadRuleUpdatedAt =
    ruleReadState.ruleUpdatedAtByName.get(ruleName) || null;

  if (!lastReadRuleUpdatedAt) {
    return "No rule was changed. Rule details are stale or missing. Call getUserRulesAndSettings again before updating this rule.";
  }

  if (lastReadRuleUpdatedAt !== currentRuleUpdatedAt.toISOString()) {
    return "No rule was changed. Rule changed since the last read. Call getUserRulesAndSettings again, then apply the update.";
  }

  return null;
}

export function buildHiddenRuleNotFoundError() {
  return hideToolErrorFromUser({
    success: false,
    error: RULE_NOT_FOUND_ERROR,
  });
}

export function buildVisibleOrgManagedRuleError() {
  return {
    success: false as const,
    error: RULE_MANAGED_BY_ORGANIZATION_ERROR,
  };
}
