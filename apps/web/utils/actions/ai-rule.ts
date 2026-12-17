"use server";

import { z } from "zod";
import type { RunRulesResult } from "@/utils/ai/choose-rule/run-rules";
import {
  runRulesBody,
  testAiCustomContentBody,
} from "@/utils/actions/ai-rule.validation";
import { setRuleRunOnThreads } from "@/utils/rule/rule";
import { assertRuleIsNotOrgManaged } from "@/utils/organizations/rules";
import { actionClient } from "@/utils/actions/safe-action";
import {
  runRulesForMessage,
  testRulesOnContent,
} from "@/utils/ai/choose-rule/run-rules-for-message";

export const runRulesAction = actionClient
  .metadata({ name: "runRules" })
  .inputSchema(runRulesBody)
  .action(
    async ({
      ctx: { emailAccountId, userId, provider, logger },
      parsedInput: { messageId, threadId, rerun, isTest, skipDraftReplies },
    }): Promise<RunRulesResult[]> =>
      runRulesForMessage({
        emailAccountId,
        userId,
        provider,
        logger,
        messageId,
        threadId,
        rerun,
        isTest,
        skipDraftReplies,
      }),
  );

export const testAiCustomContentAction = actionClient
  .metadata({ name: "testAiCustomContent" })
  .inputSchema(testAiCustomContentBody)
  .action(
    async ({
      ctx: { emailAccountId, provider, logger },
      parsedInput: { content },
    }) => testRulesOnContent({ emailAccountId, provider, logger, content }),
  );

export const setRuleRunOnThreadsAction = actionClient
  .metadata({ name: "setRuleRunOnThreads" })
  .inputSchema(z.object({ ruleId: z.string(), runOnThreads: z.boolean() }))
  .action(
    async ({
      ctx: { emailAccountId },
      parsedInput: { ruleId, runOnThreads },
    }) => {
      await assertRuleIsNotOrgManaged({ ruleId, emailAccountId });
      await setRuleRunOnThreads({ ruleId, emailAccountId, runOnThreads });
    },
  );
