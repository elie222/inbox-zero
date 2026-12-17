"use server";

import prisma from "@/utils/prisma";
import { actionClient } from "@/utils/actions/safe-action";
import { SafeError } from "@/utils/error";
import {
  addSendersToMailSplitBody,
  buildMailSplitFromPromptBody,
  createMailSplitBody,
  deleteMailSplitBody,
  reorderMailSplitsBody,
  setMailSplitBundleBody,
  setMailSplitHideFromAllBody,
  updateMailPreferencesBody,
  updateMailSplitBody,
} from "@/utils/actions/mail-split.validation";
import { aiPromptToSplitFilters } from "@/utils/ai/split/prompt-to-split";
import { getEmailAccountWithAi } from "@/utils/user/get";
import {
  addSendersToMailSplit,
  createMailSplitOrThrow,
  updateMailSplit,
  deleteMailSplit,
  reorderMailSplits,
  setMailSplitHideFromAll,
} from "@/utils/split-inbox/splits.server";
import { seedDefaultInboxBundles } from "@/utils/split-inbox/inbox-bundles.server";
import { deleteThreadSummaries } from "@/utils/thread-summary/retention";

export const createMailSplitAction = actionClient
  .metadata({ name: "createMailSplit" })
  .inputSchema(createMailSplitBody)
  .action(
    async ({
      ctx: { emailAccountId },
      parsedInput: { name, filters, matchAll, hideWhenEmpty },
    }) => {
      const split = await createMailSplitOrThrow({
        emailAccountId,
        name,
        matchAll,
        filters,
        hideWhenEmpty,
      });
      return { split };
    },
  );

export const updateMailSplitAction = actionClient
  .metadata({ name: "updateMailSplit" })
  .inputSchema(updateMailSplitBody)
  .action(
    async ({
      ctx: { emailAccountId },
      parsedInput: { id, name, filters, matchAll, hideWhenEmpty },
    }) => {
      await updateMailSplit({
        emailAccountId,
        id,
        name,
        filters,
        matchAll,
        hideWhenEmpty,
      });
    },
  );

export const addSendersToMailSplitAction = actionClient
  .metadata({ name: "addSendersToMailSplit" })
  .inputSchema(addSendersToMailSplitBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { id, senders } }) =>
    addSendersToMailSplit({ emailAccountId, id, senders }),
  );

/**
 * Turns a description into conditions the reader then reviews in the builder —
 * it never creates the split outright, so a wrong guess costs a click, not a tab.
 */
export const buildMailSplitFromPromptAction = actionClient
  .metadata({ name: "buildMailSplitFromPrompt" })
  .inputSchema(buildMailSplitFromPromptBody)
  .action(
    async ({
      ctx: { emailAccountId },
      parsedInput: { prompt, options, senders },
    }) => {
      const emailAccount = await getEmailAccountWithAi({ emailAccountId });
      if (!emailAccount) throw new SafeError("Email account not found");

      const result = await aiPromptToSplitFilters({
        emailAccount,
        prompt,
        options,
        senders,
      });

      if (!result.filters.length) {
        throw new SafeError(
          "I couldn't find filters in that — name a sender, label or category.",
        );
      }

      return {
        filters: result.filters,
        name: result.name?.trim().slice(0, 60) || null,
        matchAll: result.matchAll,
      };
    },
  );

export const deleteMailSplitAction = actionClient
  .metadata({ name: "deleteMailSplit" })
  .inputSchema(deleteMailSplitBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { id } }) =>
    deleteMailSplit({ emailAccountId, id }),
  );

export const reorderMailSplitsAction = actionClient
  .metadata({ name: "reorderMailSplits" })
  .inputSchema(reorderMailSplitsBody)
  .action(async ({ ctx: { emailAccountId }, parsedInput: { ids } }) => {
    await reorderMailSplits({ emailAccountId, ids });
  });

export const updateMailPreferencesAction = actionClient
  .metadata({ name: "updateMailPreferences" })
  .inputSchema(updateMailPreferencesBody)
  .action(
    async ({
      ctx: { emailAccountId },
      parsedInput: {
        layout,
        expandedPreview,
        bundleInbox,
        groupBySender,
        autoSummarize,
        instantReply,
        defaultSplitId,
        setup,
        remoteImages,
      },
    }) => {
      if (bundleInbox) await seedDefaultInboxBundles(emailAccountId);
      await prisma.emailAccount.update({
        where: { id: emailAccountId },
        data: {
          ...(layout === undefined ? {} : { mailLayout: layout }),
          ...(expandedPreview === undefined
            ? {}
            : { mailExpandedPreview: expandedPreview }),
          ...(bundleInbox === undefined
            ? {}
            : { mailBundleInbox: bundleInbox }),
          ...(groupBySender === undefined
            ? {}
            : { mailGroupBySender: groupBySender }),
          ...(autoSummarize === undefined
            ? {}
            : { mailAutoSummarize: autoSummarize }),
          ...(instantReply === undefined
            ? {}
            : { mailInstantReply: instantReply }),
          ...(defaultSplitId === undefined
            ? {}
            : { mailDefaultSplitId: defaultSplitId }),
          ...(setup === undefined ? {} : { mailSetup: setup }),
          ...(remoteImages === undefined
            ? {}
            : { mailRemoteImages: remoteImages }),
        },
      });
      if (autoSummarize === false) await deleteThreadSummaries(emailAccountId);
    },
  );

export const setMailSplitBundleAction = actionClient
  .metadata({ name: "setMailSplitBundle" })
  .inputSchema(setMailSplitBundleBody)
  .action(
    async ({ ctx: { emailAccountId }, parsedInput: { id, bundleInInbox } }) => {
      const { count } = await prisma.mailSplit.updateMany({
        where: { id, emailAccountId },
        data: { bundleInInbox },
      });
      if (!count) throw new SafeError("Split not found");
    },
  );

export const setMailSplitHideFromAllAction = actionClient
  .metadata({ name: "setMailSplitHideFromAll" })
  .inputSchema(setMailSplitHideFromAllBody)
  .action(
    async ({ ctx: { emailAccountId }, parsedInput: { id, hideFromAll } }) => {
      await setMailSplitHideFromAll({ emailAccountId, id, hideFromAll });
    },
  );
