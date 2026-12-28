import { type InferUITool, tool } from "ai";
import { z } from "zod";
import { ActionType, SystemType } from "@/generated/prisma/enums";
import { shouldSkipAutomatedArchiveForSender } from "@/utils/ai/automated-archive-exception";
import {
  runRules,
  type RunRulesResult,
} from "@/utils/ai/choose-rule/run-rules";
import { serializeMatchReasons } from "@/utils/ai/choose-rule/types";
import { isDeleteEmailActionEnabled } from "@/utils/delete-email-action";
import { createEmailProvider } from "@/utils/email/provider";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { isConversationStatusType } from "@/utils/reply-tracker/conversation-status-config";
import { getEmailAccountForRuleExecution } from "@/utils/user/get";
import { trackRuleToolCall } from "./shared";

const testRulesOnEmailInputSchema = z.object({
  messageId: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Exact message ID of the email to test. Use a messageId from searchInbox, readEmail, or the email the user asked to fix.",
    ),
});

export const testRulesOnEmailTool = ({
  email,
  emailAccountId,
  provider,
  logger,
}: {
  email: string;
  emailAccountId: string;
  provider: string;
  logger: Logger;
}) =>
  tool({
    description:
      "Dry-run the user's current rules and reply-tracking flow on one real email (using its full thread) and return where it would land (labels, inbox/archived, To Reply / conversation status, and matched rules), without applying anything. After changing rules to fix how emails were handled, test the email in question, or a recent example found with searchInbox, and report where it would land rather than internal model confidence scores. Only tell the user it is fixed if dryRunOutcome shows what they wanted; note that To Reply can still match alongside a custom rule unless excluded on the To Reply rule itself (for example via updateLearnedPatterns). Draft replies are not generated or listed.",
    inputSchema: testRulesOnEmailInputSchema,
    execute: async ({ messageId }) => {
      trackRuleToolCall({ tool: "test_rules_on_email", email, logger });

      try {
        const [emailAccount, rules, emailProvider] = await Promise.all([
          getEmailAccountForRuleExecution({ emailAccountId }),
          prisma.rule.findMany({
            where: { emailAccountId, enabled: true },
            include: { actions: true },
          }),
          createEmailProvider({ emailAccountId, provider, logger }),
        ]);
        if (!emailAccount) return { messageId, error: "Account not found" };

        const message = await emailProvider.getMessage(messageId);

        const results = await runRules({
          isTest: true,
          useRealThread: true,
          skipDraftReplies: true,
          provider: emailProvider,
          message,
          rules,
          emailAccount,
          logger,
          modelType: "chat",
        });

        const matches = results.filter((result) => result.rule);
        const selectionMetadata = results[0]?.selectionMetadata;
        const skippedConversationReason =
          results.find((result) => result.skippedConversationReason)
            ?.skippedConversationReason ?? null;

        return {
          messageId,
          dryRunOutcome: buildDryRunOutcome({
            from: message.headers.from,
            matches,
            skippedConversationReason,
          }),
          matchedRules: matches.map((result) => ({
            ruleName: result.rule!.name,
            systemType: result.rule!.systemType ?? null,
            reason: result.reason ?? null,
            matchMetadata: serializeMatchReasons(result.matchReasons) ?? null,
            actions: (result.actionItems ?? []).map((action) => ({
              type: action.type,
              label: action.label ?? null,
              folderName: action.folderName ?? null,
            })),
          })),
          noMatchReason: matches.length ? null : (results[0]?.reason ?? null),
          rulesSkippedByLearnedExclusions:
            selectionMetadata?.learnedPatternExcludedRules.map((excluded) => ({
              ruleName: excluded.ruleName,
              excludedValue: excluded.itemValue,
            })) ?? [],
          skippedThreadRuleNames:
            selectionMetadata?.skippedThreadRuleNames ?? [],
          filteredConversationRuleNames:
            selectionMetadata?.filteredConversationRuleNames ?? [],
          conversationFilterReason:
            selectionMetadata?.conversationFilterReason ?? null,
        };
      } catch (error) {
        logger.error("Failed to test rules on email", { error });
        return { messageId, error: "Failed to test rules on this email" };
      }
    },
  });

export type TestRulesOnEmailTool = InferUITool<
  ReturnType<typeof testRulesOnEmailTool>
>;

function buildDryRunOutcome({
  from,
  matches,
  skippedConversationReason,
}: {
  from: string;
  matches: RunRulesResult[];
  skippedConversationReason: string | null;
}) {
  const actions = matches.flatMap((result) => result.actionItems ?? []);
  const labelsToApply = [
    ...new Set(
      actions
        .filter((action) => action.type === ActionType.LABEL && action.label)
        .map((action) => action.label as string),
    ),
  ];
  const foldersToMoveTo = [
    ...new Set(
      actions
        .filter(
          (action) =>
            action.type === ActionType.MOVE_FOLDER && action.folderName,
        )
        .map((action) => action.folderName as string),
    ),
  ];
  const wouldArchive = actions.some(
    (action) =>
      action.type === ActionType.ARCHIVE &&
      !shouldSkipAutomatedArchiveForSender({
        actionType: action.type,
        from,
      }),
  );
  const wouldDelete =
    isDeleteEmailActionEnabled() &&
    actions.some((action) => action.type === ActionType.DELETE);
  const wouldMarkSpam = actions.some(
    (action) => action.type === ActionType.MARK_SPAM,
  );
  const wouldMarkAsRead = actions.some(
    (action) => action.type === ActionType.MARK_READ,
  );
  const conversationRule = matches.find(
    (result) =>
      result.rule?.systemType &&
      isConversationStatusType(result.rule.systemType),
  )?.rule;
  const conversationStatus = conversationRule?.systemType ?? null;

  return {
    labelsToApply,
    foldersToMoveTo,
    wouldArchive,
    wouldDelete,
    wouldMarkSpam,
    wouldMarkAsRead,
    staysInInbox:
      !wouldArchive &&
      !wouldDelete &&
      !wouldMarkSpam &&
      foldersToMoveTo.length === 0,
    conversationStatus,
    wouldBeMarkedToReply: conversationStatus === SystemType.TO_REPLY,
    conversationSkippedReason: skippedConversationReason,
  };
}
