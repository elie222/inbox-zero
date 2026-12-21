"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { ageToCutoff } from "@/utils/bulk-actions/ages";
import { countInboxOlderThan } from "@/utils/bulk-actions/count";
import {
  startGetMeToZero,
  startViewBulkAction,
  stopBulkRun,
  undoBulkRun,
} from "@/utils/bulk-actions/runs";
import {
  bulkRunIdBody,
  countGetMeToZeroBody,
  startGetMeToZeroBody,
  startViewBulkActionBody,
} from "@/utils/bulk-actions/validation";
import { createEmailProvider } from "@/utils/email/provider";
import { notifyMailboxChanged } from "@/utils/mailbox-push";
import { moveToSplit } from "@/utils/split-inbox/move-to-split";
import {
  moveToSplitBody,
  threadSplitOverridesBody,
} from "@/utils/split-inbox/move-to-split.validation";
import { setThreadSplitOverrides } from "@/utils/split-inbox/thread-overrides";
import { z } from "zod";

// Get Me To Zero, Bulk Actions (undo for 7 days), an action on every
// conversation in a view, and Move to Important / Other. The MCP tools call
// the same helpers.

export const countGetMeToZeroAction = actionClient
  .metadata({ name: "countGetMeToZero" })
  .inputSchema(countGetMeToZeroBody)
  .action(
    async ({
      ctx: { emailAccountId, provider, logger },
      parsedInput: { age, includeStarred },
    }) => {
      const emailProvider = await createEmailProvider({
        emailAccountId,
        provider,
        logger,
      });
      return countInboxOlderThan({
        emailProvider,
        cutoff: ageToCutoff(age),
        includeStarred,
      });
    },
  );

export const startGetMeToZeroAction = actionClient
  .metadata({ name: "startGetMeToZero" })
  .inputSchema(
    startGetMeToZeroBody.extend({
      description: z.string().trim().min(1).max(200),
    }),
  )
  .action(
    async ({
      ctx: { emailAccountId, logger },
      parsedInput: { age, includeStarred, description },
    }) =>
      startGetMeToZero({
        emailAccountId,
        age,
        includeStarred,
        description,
        logger,
      }),
  );

export const startViewBulkActionAction = actionClient
  .metadata({ name: "startViewBulkAction" })
  .inputSchema(startViewBulkActionBody)
  .action(
    async ({
      ctx: { emailAccountId, logger },
      parsedInput: { action, query, viewName },
    }) =>
      startViewBulkAction({
        emailAccountId,
        action,
        query,
        description: viewName,
        logger,
      }),
  );

export const undoBulkRunAction = actionClient
  .metadata({ name: "undoBulkRun" })
  .inputSchema(bulkRunIdBody)
  .action(async ({ ctx: { emailAccountId, logger }, parsedInput: { runId } }) =>
    undoBulkRun({ emailAccountId, runId, logger }),
  );

export const stopBulkRunAction = actionClient
  .metadata({ name: "stopBulkRun" })
  .inputSchema(bulkRunIdBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { runId } }) =>
    stopBulkRun({ emailAccountId, runId }),
  );

export const moveToSplitAction = actionClient
  .metadata({ name: "moveToSplit" })
  .inputSchema(moveToSplitBody)
  .action(
    async ({
      ctx: { emailAccountId, emailAccount, provider, logger },
      parsedInput: { target, scope, threadId, sender },
    }) => {
      const emailProvider = await createEmailProvider({
        emailAccountId,
        provider,
        logger,
      });
      const result = await moveToSplit({
        emailAccountId,
        emailProvider,
        ownerEmail: emailAccount.email,
        target,
        scope,
        threadId,
        sender,
      });
      // Open mail views pick the re-sorted mail up without waiting for sync.
      await notifyMailboxChanged({ emailAccountId, logger });
      return result;
    },
  );

/**
 * Records Move to Important / Move to Other for conversations the mail
 * screen moved through its own engine (Gmail), and puts back what they had
 * on undo. Returns what each conversation had before.
 */
export const setThreadSplitOverridesAction = actionClient
  .metadata({ name: "setThreadSplitOverrides" })
  .inputSchema(threadSplitOverridesBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { overrides } }) => ({
    previous: await setThreadSplitOverrides({ emailAccountId, overrides }),
  }));
