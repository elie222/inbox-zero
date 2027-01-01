import { type InferUITool, tool } from "ai";
import { z } from "zod";
import type { Logger } from "@/utils/logger";
import type { ExecutedRuleStatus } from "@/generated/prisma/enums";
import { serializedMatchMetadataSchema } from "@/utils/ai/assistant/chat-context-validation";
import { createEmailProvider } from "@/utils/email/provider";
import prisma from "@/utils/prisma";
import { trackRuleToolCall } from "./shared";

const THREAD_FALLBACK_MAX_EXECUTIONS = 20;

const getRuleExecutionForMessageInputSchema = z.object({
  messageId: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Exact message ID for the processed email. Use a messageId from searchInbox or readEmail.",
    ),
});

type RuleExecutionEvidence =
  | {
      state: "NO_EXECUTION_RECORDS";
      rootCauseKnown: false;
      summary: string;
    }
  | {
      state: "INCONCLUSIVE_SKIPPED_RECORDS";
      rootCauseKnown: false;
      summary: string;
    }
  | {
      state: "RECORDED_EXECUTIONS";
      rootCauseKnown: null;
      summary: string;
    };

type GetRuleExecutionForMessageOutput =
  | {
      messageId: string;
      threadId: string | null;
      matchedBy: "message" | "thread" | null;
      evidence: RuleExecutionEvidence;
      executions: Array<{
        executedRuleId: string;
        messageId: string;
        ruleId: string | null;
        ruleName: string | null;
        status: ExecutedRuleStatus;
        executedAt: string;
        reason: string | null;
        matchMetadata: z.infer<typeof serializedMatchMetadataSchema>;
        automated: boolean;
        actions: Array<{
          type: string;
          executionStatus: string | null;
          label: string | null;
          labelId: string | null;
          subject: string | null;
          to: string | null;
          cc: string | null;
          bcc: string | null;
          url: string | null;
          folderName: string | null;
        }>;
      }>;
    }
  | {
      messageId: string;
      error: string;
    };

const executedRuleSelect = {
  id: true,
  messageId: true,
  ruleId: true,
  threadId: true,
  createdAt: true,
  status: true,
  reason: true,
  matchMetadata: true,
  automated: true,
  actionItems: {
    select: {
      type: true,
      executionStatus: true,
      label: true,
      labelId: true,
      subject: true,
      to: true,
      cc: true,
      bcc: true,
      url: true,
      folderName: true,
    },
  },
  rule: {
    select: {
      id: true,
      name: true,
    },
  },
} as const;

export const getRuleExecutionForMessageTool = ({
  email,
  emailAccountId,
  provider,
  logger,
}: {
  email: string;
  emailAccountId: string;
  provider?: string;
  logger: Logger;
}) =>
  tool({
    description:
      "Fetch recorded rule executions for a message ID, falling back to the same thread when the message (e.g. a draft or reply) has no direct record. Returns an evidence summary plus executions (status, matched rule, reason, and actions like drafting, labeling, archiving, or forwarding). Use this when the user asks why an email was handled a certain way, whether a rule created a draft, or whether multiple rules matched. For setup questions, explain that initial setup labels existing mail but intentionally skips archiving it. New arrivals follow the full rule. Neither a label-only run nor current settings prove setup processed this message. When rootCauseKnown is false, say the cause cannot be determined from the available evidence; do not infer even a likely cause from rule configuration or message content.",
    inputSchema: getRuleExecutionForMessageInputSchema,
    execute: async ({
      messageId,
    }): Promise<GetRuleExecutionForMessageOutput> => {
      trackRuleToolCall({
        tool: "get_rule_execution_for_message",
        email,
        logger,
      });

      try {
        let executedRules = await prisma.executedRule.findMany({
          where: {
            emailAccountId,
            messageId,
          },
          orderBy: { createdAt: "desc" },
          select: executedRuleSelect,
        });

        let matchedBy: "message" | "thread" | null =
          executedRules.length > 0 ? "message" : null;
        let resolvedThreadId: string | null =
          executedRules[0]?.threadId ?? null;

        // Drafts and follow-up replies have a different messageId than the
        // incoming message that triggered rule execution on the same thread.
        if (executedRules.length === 0 && provider) {
          resolvedThreadId = await resolveThreadIdForMessage({
            emailAccountId,
            provider,
            messageId,
            logger,
          });
          if (resolvedThreadId) {
            executedRules = await prisma.executedRule.findMany({
              where: {
                emailAccountId,
                threadId: resolvedThreadId,
              },
              orderBy: { createdAt: "desc" },
              take: THREAD_FALLBACK_MAX_EXECUTIONS,
              select: executedRuleSelect,
            });
            if (executedRules.length > 0) {
              matchedBy = "thread";
            }
          }
        }

        const executions = executedRules.map((executedRule) => ({
          executedRuleId: executedRule.id,
          messageId: executedRule.messageId,
          ruleId: executedRule.ruleId,
          ruleName: executedRule.rule?.name ?? null,
          status: executedRule.status,
          executedAt: executedRule.createdAt.toISOString(),
          reason: executedRule.reason,
          matchMetadata:
            serializedMatchMetadataSchema.safeParse(executedRule.matchMetadata)
              .data ?? null,
          automated: executedRule.automated,
          actions: executedRule.actionItems.map((action) => ({
            type: action.type,
            executionStatus: action.executionStatus,
            label: action.label,
            labelId: action.labelId,
            subject: action.subject,
            to: action.to,
            cc: action.cc,
            bcc: action.bcc,
            url: action.url,
            folderName: action.folderName,
          })),
        }));

        return {
          messageId,
          threadId: resolvedThreadId,
          matchedBy,
          evidence: getExecutionEvidence(executions, matchedBy),
          executions,
        };
      } catch (error) {
        logger.error("Failed to load rule execution for message", {
          error,
          messageId,
        });
        return {
          messageId,
          error: "Failed to load rule execution for message",
        };
      }
    },
  });

export type GetRuleExecutionForMessageTool = InferUITool<
  ReturnType<typeof getRuleExecutionForMessageTool>
>;

async function resolveThreadIdForMessage({
  emailAccountId,
  provider,
  messageId,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  messageId: string;
  logger: Logger;
}): Promise<string | null> {
  try {
    const emailProvider = await createEmailProvider({
      emailAccountId,
      provider,
      logger,
    });
    const message = await emailProvider.getMessage(messageId);
    return message.threadId || null;
  } catch (error) {
    logger.warn("Could not resolve threadId for rule execution fallback", {
      error,
      messageId,
    });
    return null;
  }
}

function getExecutionEvidence(
  executions: Array<{
    ruleId: string | null;
    status: ExecutedRuleStatus;
    matchMetadata: unknown;
    actions: unknown[];
  }>,
  matchedBy: "message" | "thread" | null,
): RuleExecutionEvidence {
  if (executions.length === 0) {
    return {
      state: "NO_EXECUTION_RECORDS",
      rootCauseKnown: false,
      summary:
        "No execution records were found. This is missing evidence, not proof that processing never ran or of why a rule did not match.",
    };
  }

  if (executions.every(isInconclusiveSkippedExecution)) {
    return {
      state: "INCONCLUSIVE_SKIPPED_RECORDS",
      rootCauseKnown: false,
      summary:
        "Only inconclusive skipped execution records were found. They do not establish whether a specific rule matched, was later deleted, or why processing was skipped.",
    };
  }

  if (matchedBy === "thread") {
    return {
      state: "RECORDED_EXECUTIONS",
      rootCauseKnown: null,
      summary:
        "No execution record was found for this exact messageId; returning recorded executions from other messages in the same thread (e.g. the email that triggered a draft). Use each execution's messageId, rule, status, reason, match metadata, and actions to explain only what those records establish.",
    };
  }

  return {
    state: "RECORDED_EXECUTIONS",
    rootCauseKnown: null,
    summary:
      "Recorded rule executions are available. Use each execution's rule, status, reason, match metadata, and actions to explain only what those records establish.",
  };
}

function isInconclusiveSkippedExecution(execution: {
  ruleId: string | null;
  status: ExecutedRuleStatus;
  matchMetadata: unknown;
  actions: unknown[];
}) {
  return (
    execution.ruleId === null &&
    execution.status === "SKIPPED" &&
    execution.matchMetadata === null &&
    execution.actions.length === 0
  );
}
