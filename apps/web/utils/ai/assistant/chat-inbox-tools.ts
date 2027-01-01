import { createHash } from "node:crypto";
import { tryGetSendAsEmails, matchesUserAddress } from "@/utils/email/send-as";
import { type InferUITool, tool } from "ai";
import { z } from "zod";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { posthogCaptureEvent } from "@/utils/posthog";
import { createEmailProvider } from "@/utils/email/provider";
import { isGoogleProvider } from "@/utils/email/provider-types";
import {
  extractEmailAddress,
  extractEmailAddresses,
  extractUniqueEmailAddresses,
  isValidEmail,
  splitRecipientList,
} from "@/utils/email";
import { getRuleLabel } from "@/utils/rule/consts";
import { SystemType } from "@/generated/prisma/enums";
import type { EmailProvider } from "@/utils/email/types";
import type { ParsedMessage } from "@/utils/types";
import { getEmailForLLM } from "@/utils/get-email-from-message";
import { getFormattedSenderAddress } from "@/utils/email/get-formatted-sender-address";
import { runWithBoundedConcurrency } from "@/utils/async";
import { findNestedLabelMatches } from "@/utils/label/find-nested-label-matches";
import { normalizeLabelName } from "@/utils/label/normalize-label-name";
import { isReservedReviewBypassLabel } from "@/utils/review-before-delete";
import { resolveLabelNameAndId } from "@/utils/label/resolve-label";
import { applyLabelToThread } from "@/utils/label/apply-label-to-thread";
import {
  buildMicrosoftSearchErrorResult,
  normalizeOutlookSearchInput,
  runOutlookSearch,
} from "@/utils/outlook/assistant-search";
import { sleep } from "@/utils/sleep";
import { archiveCategory } from "@/utils/categorize/senders/archive-category";
import { getCategoryOverview } from "@/utils/categorize/senders/get-category-overview";
import { startBulkCategorization } from "@/utils/categorize/senders/start-bulk-categorization";
import {
  type ManageInboxAction,
  manageInboxActions,
  requiresSenderEmails,
} from "@/utils/ai/assistant/manage-inbox-actions";
import { hideToolErrorFromUser } from "@/utils/ai/assistant/tool-error-visibility";
import {
  addChatActionTotals,
  type ChatActionTotals,
} from "@/utils/ai/assistant/chat-action-totals";
import { isThreadNotFoundError } from "@/utils/email/thread-not-found";
import {
  type AutomaticUnsubscribeResult,
  unsubscribeSenderAndMark,
} from "@/utils/senders/unsubscribe";
import { getSenderUnsubscribeSource } from "@/utils/senders/source";
import {
  getCategorizationProgress,
  getCategorizationStatusSnapshot,
} from "@/utils/redis/categorization-progress";
import {
  extractErrorInfo as extractGmailErrorInfo,
  isRetryableError as isGmailRetryableError,
} from "@/utils/gmail/retry";
import {
  isAllowedMicrosoftGraphPageToken,
  microsoftGraphPageTokenSchema,
} from "@/utils/outlook/page-token";
import { validateUserAndAiAccess } from "@/utils/user/validate";
import { SafeError } from "@/utils/error";
import { notifyMailboxChanged } from "@/utils/mailbox-push";

const SEARCH_INBOX_MAX_RESULTS = 20;
const SEARCH_INBOX_PAGE_TOKEN_PREFIX = "search:";
const MAX_SENDER_CATEGORIZATION_WAIT_MS = 1500;
const recipientListSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (recipientList) => hasOnlyValidRecipients(recipientList),
    "must include valid email address(es)",
  );
const toRecipientFieldSchema = recipientListSchema.describe(
  'Recipient email list. Must include valid email addresses (for example "Name <person@domain.com>" or "person@domain.com"). If the user only gives a name, resolve the address first (for example using searchInbox).',
);
const ccRecipientFieldSchema = recipientListSchema
  .nullish()
  .describe(
    "CC recipients. Only include if the user explicitly asks to CC someone. Do not add CC on your own.",
  );
const bccRecipientFieldSchema = recipientListSchema
  .nullish()
  .describe(
    "BCC recipients. Only include if the user explicitly asks to BCC someone. Do not add BCC on your own.",
  );
const recipientFieldsSchema = {
  to: toRecipientFieldSchema,
  cc: ccRecipientFieldSchema,
  bcc: bccRecipientFieldSchema,
};
const sendEmailToolInputSchema = z
  .object({
    ...recipientFieldsSchema,
    subject: z.string().trim().min(1).max(300).describe("Email subject line."),
    messageHtml: z
      .string()
      .trim()
      .min(1)
      .describe("HTML body content for the email draft."),
  })
  .strict();
const replyEmailToolInputSchema = z
  .object({
    messageId: z
      .string()
      .trim()
      .min(1)
      .describe(
        "Message ID to reply to. Use a messageId returned by searchInbox.",
      ),
    content: z
      .string()
      .trim()
      .min(1)
      .max(10_000)
      .describe("Reply body content to include in the draft."),
    replyAll: z
      .boolean()
      .optional()
      .describe(
        "Set true only when the user asks to reply all; automatically CCs other recipients from the original email (excluding the user's own address).",
      ),
    cc: ccRecipientFieldSchema,
    bcc: bccRecipientFieldSchema,
  })
  .strict();
const forwardEmailToolInputSchema = z
  .object({
    messageId: z
      .string()
      .trim()
      .min(1)
      .describe(
        "Message ID to forward. Use a messageId returned by searchInbox.",
      ),
    ...recipientFieldsSchema,
    content: z
      .string()
      .trim()
      .max(5000)
      .nullish()
      .describe("Optional note to add above the forwarded message."),
  })
  .strict();

type InboxToolOptions = {
  email: string;
  emailAccountId: string;
  provider: string;
  logger: Logger;
  chatId?: string;
  responseSurface?: "web" | "messaging";
};

type ProviderToolFactory = (options: InboxToolOptions) => unknown;

function resolveProviderToolFactory<
  TFactories extends Record<string, ProviderToolFactory> & {
    google: ProviderToolFactory;
  },
>(provider: string, factories: TFactories): TFactories[keyof TFactories] {
  return (factories[provider] ??
    factories.google) as TFactories[keyof TFactories];
}

const outlookAccountOverviewTool = (options: InboxToolOptions) =>
  accountOverviewTool({
    ...options,
    taxonomyKey: "categories",
    description:
      "Get account context for inbox operations such as provider details, category context, meeting-brief settings, and attachment-filing folder settings.",
  });

const gmailAccountOverviewTool = (options: InboxToolOptions) =>
  accountOverviewTool({
    ...options,
    taxonomyKey: "labels",
    description:
      "Get account context for inbox operations such as provider details, label context, meeting-brief settings, and attachment-filing settings.",
  });

const accountOverviewTools = {
  google: gmailAccountOverviewTool,
  microsoft: outlookAccountOverviewTool,
};

export const getAccountOverviewTool = (options: InboxToolOptions) =>
  resolveProviderToolFactory(options.provider, accountOverviewTools)(options);

const accountOverviewTool = ({
  email,
  emailAccountId,
  provider,
  logger,
  taxonomyKey,
  description,
}: InboxToolOptions & {
  taxonomyKey: "categories" | "labels";
  description: string;
}) =>
  tool({
    description,
    inputSchema: z.object({}),
    execute: async () => {
      trackToolCall({ tool: "get_account_overview", email, logger });
      try {
        const [emailAccount, labelNames] = await Promise.all([
          prisma.emailAccount.findUnique({
            where: { id: emailAccountId },
            select: {
              email: true,
              timezone: true,
              meetingBriefingsEnabled: true,
              meetingBriefingsMinutesBefore: true,
              meetingBriefsSendEmail: true,
              filingEnabled: true,
              filingPrompt: true,
              filingFolders: {
                select: {
                  folderName: true,
                  folderPath: true,
                },
                take: 50,
              },
              driveConnections: {
                select: {
                  id: true,
                },
                take: 1,
              },
            },
          }),
          listLabelNames({
            emailAccountId,
            provider,
            logger,
          }),
        ]);

        if (!emailAccount) {
          return { error: "Email account not found" };
        }

        return {
          account: {
            email: emailAccount.email,
            provider,
            timezone: emailAccount.timezone,
          },
          meetingBriefs: {
            enabled: emailAccount.meetingBriefingsEnabled,
            minutesBefore: emailAccount.meetingBriefingsMinutesBefore,
            sendEmail: emailAccount.meetingBriefsSendEmail,
          },
          attachmentFiling: {
            enabled: emailAccount.filingEnabled,
            promptConfigured: Boolean(emailAccount.filingPrompt),
            driveConnected: emailAccount.driveConnections.length > 0,
            folders: emailAccount.filingFolders.map((folder) => ({
              name: folder.folderName,
              path: folder.folderPath,
            })),
          },
          [taxonomyKey]: {
            count: labelNames.length,
            names: labelNames.slice(0, 200),
          },
        };
      } catch (error) {
        logger.error("Failed to load account overview", { error });
        return {
          error: "Failed to load account overview",
        };
      }
    },
  });

export type GetAccountOverviewTool = InferUITool<
  ReturnType<typeof getAccountOverviewTool>
>;

const getSenderCategorizationStatusInputSchema = z.object({
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(MAX_SENDER_CATEGORIZATION_WAIT_MS)
    .default(0)
    .describe(
      "Optional server-side wait before reading progress. Use for short bounded polling only.",
    ),
});

const manageSenderCategoryInputSchema = z
  .object({
    action: z
      .literal("archive_category")
      .describe("Category cleanup action. Only archive_category is supported."),
    categoryId: z
      .string()
      .trim()
      .min(1)
      .nullish()
      .describe(
        "Exact category ID from getSenderCategoryOverview. Prefer this when available.",
      ),
    categoryName: z
      .string()
      .trim()
      .min(1)
      .nullish()
      .describe(
        'Exact category name from getSenderCategoryOverview. Supports the special name "Uncategorized".',
      ),
  })
  .refine((value) => Boolean(value.categoryId || value.categoryName), {
    message: "categoryId or categoryName is required",
  });

export const getSenderCategoryOverviewTool = ({
  email,
  emailAccountId,
  logger,
}: {
  email: string;
  emailAccountId: string;
  logger: Logger;
}) =>
  tool({
    description:
      "Inspect sender categories for the current account. Returns exact category names, sender counts, sample senders, uncategorized sender count, and current categorization progress. Use this before any category-based cleanup, and prefer it over searchInbox when the user asks to clean up by category. If the user only wants the threads already shown or a small explicit set of emails, stay with searchInbox and manageInbox instead.",
    inputSchema: z.object({}),
    execute: async () => {
      trackToolCall({ tool: "get_sender_category_overview", email, logger });

      try {
        return await getCategoryOverview({ emailAccountId });
      } catch (error) {
        logger.error("Failed to load sender category overview", { error });
        return {
          error: "Failed to load sender category overview",
        };
      }
    },
  });

export type GetSenderCategoryOverviewTool = InferUITool<
  ReturnType<typeof getSenderCategoryOverviewTool>
>;

export const startSenderCategorizationTool = ({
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
      "Start sender categorization for the current account. This creates default categories if needed, turns on automatic sender categorization as a lasting setting, queues uncategorized senders for AI categorization, and returns current progress. Use this only when category cleanup is needed and getSenderCategoryOverview shows category coverage is not ready. Unless the user explicitly asked to categorize their senders, offer to start it and wait for their confirmation before calling this. After starting, poll getSenderCategorizationStatus only briefly before deciding whether cleanup can continue. Safe to call again: if a run is already active, it returns the existing run instead of starting a duplicate job.",
    inputSchema: z.object({}),
    execute: async () => {
      trackToolCall({ tool: "start_sender_categorization", email, logger });

      try {
        await validateUserAndAiAccess({ emailAccountId });

        const emailProvider = await createEmailProvider({
          emailAccountId,
          provider,
          logger,
        });

        return await startBulkCategorization({
          emailAccountId,
          emailProvider,
          logger,
        });
      } catch (error) {
        if (error instanceof SafeError && error.statusCode === 403) {
          logger.info("Sender categorization needs AI access");
          return {
            upgradeRequired: true as const,
            message:
              "Nothing was started. Sender categorization needs AI access on this account, and the chat is showing the user how to enable it.",
          };
        }

        if (error instanceof SafeError) {
          logger.warn("Unable to start sender categorization", { error });
          return { error: error.message };
        }

        logger.error("Failed to start sender categorization", { error });
        return {
          error: "Failed to start sender categorization",
        };
      }
    },
  });

export type StartSenderCategorizationTool = InferUITool<
  ReturnType<typeof startSenderCategorizationTool>
>;

export const getSenderCategorizationStatusTool = ({
  email,
  emailAccountId,
  logger,
}: {
  email: string;
  emailAccountId: string;
  logger: Logger;
}) =>
  tool({
    description: `Check sender categorization progress. Use this after startSenderCategorization to show progress in chat or to poll briefly before deciding whether category cleanup can continue. Keep polling bounded to short waits only, with at most 3 polls and waitMs no higher than ${MAX_SENDER_CATEGORIZATION_WAIT_MS} per poll. If categorization is still running after that bounded polling, stop and report the progress instead of falling back to manual searchInbox pagination. waitMs optionally delays the read server-side. This does not change inbox state.`,
    inputSchema: getSenderCategorizationStatusInputSchema,
    execute: async ({ waitMs }) => {
      trackToolCall({
        tool: "get_sender_categorization_status",
        email,
        logger,
      });

      try {
        const boundedWaitMs = Math.min(
          waitMs,
          MAX_SENDER_CATEGORIZATION_WAIT_MS,
        );

        if (boundedWaitMs > 0) {
          await sleep(boundedWaitMs);
        }

        const progress = await getCategorizationProgress({ emailAccountId });
        return getCategorizationStatusSnapshot(progress);
      } catch (error) {
        logger.error("Failed to load sender categorization status", { error });
        return {
          error: "Failed to load sender categorization status",
        };
      }
    },
  });

export type GetSenderCategorizationStatusTool = InferUITool<
  ReturnType<typeof getSenderCategorizationStatusTool>
>;

export const manageSenderCategoryTool = ({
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
      'Archive all mail from senders currently assigned to one sender category. Use this only after getSenderCategoryOverview confirmed the exact category ID or exact category name the user wants. Prefer categoryId when available. Supports the special category name "Uncategorized". If the requested category name does not exactly exist, do not guess; list the available category names and ask a brief clarification question instead. Do not use this for thread-level cleanup or arbitrary search results; use manageInbox instead.',
    inputSchema: manageSenderCategoryInputSchema,
    execute: async ({ categoryId, categoryName }) => {
      trackToolCall({ tool: "manage_sender_category", email, logger });

      try {
        const emailProvider = await createEmailProvider({
          emailAccountId,
          provider,
          logger,
        });

        return await archiveCategory({
          email,
          emailAccountId,
          emailProvider,
          logger,
          categoryId,
          categoryName,
        });
      } catch (error) {
        logger.error("Failed to manage sender category", { error });
        return {
          error: "Failed to manage sender category",
        };
      }
    },
  });

export type ManageSenderCategoryTool = InferUITool<
  ReturnType<typeof manageSenderCategoryTool>
>;

const searchInboxBaseFields = {
  limit: z
    .number()
    .int()
    .default(SEARCH_INBOX_MAX_RESULTS)
    .transform((value) =>
      Math.min(Math.max(value, 1), SEARCH_INBOX_MAX_RESULTS),
    )
    .describe(
      `Maximum number of messages to return, up to ${SEARCH_INBOX_MAX_RESULTS}. Larger values are clamped; use pagination for more results.`,
    ),
  pageToken: microsoftGraphPageTokenSchema.describe(
    "nextPageToken from a prior searchInbox result. It continues that search with its original query and filters, so other search fields can be omitted.",
  ),
};

export const gmailSearchQuerySchema = z
  .string()
  .trim()
  .max(500)
  .describe(
    "Gmail search query. Required unless pageToken is set. Use from:person@example.com for an exact sender search. Also supports: to:, subject:, in:inbox, is:unread, has:attachment, after:YYYY/MM/DD, before:YYYY/MM/DD, label:, newer_than:, older_than:.",
  );

const gmailSearchInboxInputSchema = z
  .object({
    query: gmailSearchQuerySchema.optional(),
    ...searchInboxBaseFields,
  })
  .refine((value) => Boolean(value.query || value.pageToken), {
    message: "query or pageToken is required",
  });

const gmailSearchPageStateSchema = z.object({
  query: gmailSearchQuerySchema,
  pageToken: z.string().min(1),
});

export const outlookSearchFilterFields = {
  query: z
    .string()
    .trim()
    .max(500)
    .default("")
    .describe(
      "Outlook search for a sender name or brand, recipient, subject, message content, or date/age filters. Use to:person@example.com for an exact recipient. Do not put an exact sender address, mailbox category, folder, mail class, or read/unread state here.",
    ),
  fromEmail: z
    .string()
    .trim()
    .refine(isValidEmail, "Invalid email address")
    .nullish()
    .describe(
      "Exact sender email address. Use this instead of query when the sender address is known.",
    ),
  readState: z
    .enum(["read", "unread"])
    .nullish()
    .describe(
      "Structured read-state filter. For mark-as-read requests use unread; for mark-as-unread requests use read.",
    ),
  categoryName: z
    .string()
    .trim()
    .min(1)
    .nullish()
    .describe(
      "Exact Outlook category name or category ID. Filters by category membership; use folderName for mail folders.",
    ),
  folderName: z
    .string()
    .trim()
    .min(1)
    .nullish()
    .describe(
      "Exact Outlook mail folder name, folder path, or folder ID from listFolders. Filters messages in that folder, independently of categories. Use a path or ID when folder names are ambiguous.",
    ),
};

const outlookSearchInboxInputSchema = z
  .object({ ...outlookSearchFilterFields, ...searchInboxBaseFields })
  .refine(
    (value) =>
      Boolean(
        value.pageToken ||
          value.query ||
          value.fromEmail ||
          value.readState ||
          value.categoryName ||
          value.folderName,
      ),
    {
      message:
        "pageToken, query, fromEmail, readState, categoryName, or folderName is required",
    },
  );

const outlookSearchPageStateSchema = z.object({
  ...outlookSearchFilterFields,
  pageToken: z.string().min(1).refine(isAllowedMicrosoftGraphPageToken),
});

const gmailSearchInboxTool = ({
  email,
  emailAccountId,
  provider,
  logger,
}: InboxToolOptions) =>
  tool({
    description:
      "Search inbox messages and return concise message metadata. Returns at most 20 messages per call. When resultSizeEstimate is returned, it is Gmail's approximate total match count (not exact). If hasMore=true, more matches remain; for bulk or all-matching requests, keep calling searchInbox with nextPageToken until hasMore=false before reporting completion. totalReturned is only the number of messages returned by this call, so do not present it or a single search page as an exact mailbox, folder, or label count. If the tool returns an error or provider search feedback instead of messages, treat the lookup as inconclusive rather than evidence that the email is absent.",
    inputSchema: gmailSearchInboxInputSchema,
    execute: async (input) => {
      trackToolCall({ tool: "search_inbox", email, logger });

      const { limit } = input;
      let query = input.query ?? "";

      try {
        const page = decodeSearchInboxPageToken(
          input.pageToken,
          gmailSearchPageStateSchema,
        );
        if (page) query = page.query;

        const emailProvider = await createEmailProvider({
          emailAccountId,
          provider,
          logger,
        });

        const [searchResult, labels] = await Promise.all([
          emailProvider.searchMessages({
            query,
            maxResults: limit ?? SEARCH_INBOX_MAX_RESULTS,
            pageToken: page?.pageToken,
          }),
          getLabelsForSearchResults({ emailProvider, logger }),
        ]);

        return {
          ...formatSearchInboxResult({
            searchResult,
            queryUsed: query,
            labels,
            taxonomyNamesKey: "labelNames",
            isContinuation: Boolean(page?.pageToken),
          }),
          nextPageToken: encodeSearchInboxPageToken(
            { query },
            searchResult.nextPageToken,
          ),
        };
      } catch (error) {
        // Provider failures are logged and flushed at the provider boundary.
        const errorInfo = extractGmailErrorInfo(error);
        const { retryable } = isGmailRetryableError(errorInfo);
        return {
          queryUsed: query,
          error: "Failed to search inbox",
          searchFeedback: {
            status: errorInfo.status,
            message: (
              errorInfo.errorMessage || "Gmail search request failed"
            ).slice(0, 300),
            retryable,
          },
        };
      }
    },
  });

const outlookSearchInboxTool = ({
  email,
  emailAccountId,
  provider,
  logger,
}: InboxToolOptions) =>
  tool({
    description:
      "Search inbox messages and return concise message metadata. Returns at most 20 messages per call. If hasMore=true, more matches remain; for bulk or all-matching requests, keep calling searchInbox with nextPageToken until hasMore=false and collect all matching threadIds before writing in batches, even when the current page has zero messages. Report the summed successCount from action results, and disclose any failures or remaining pages. Outlook filtered searches can return an empty page before later matching pages. For folder/category count questions, use only folderName/categoryName with no query or other filters and report exactCount, the full-scope message count including drafts. If countError is returned, the exact total is unavailable. totalReturned is only this page size and is never an exact mailbox, folder, or category total. If the tool returns an error or provider search feedback instead of messages, treat the lookup as inconclusive rather than evidence that the email is absent.",
    inputSchema: outlookSearchInboxInputSchema,
    execute: async (input) => {
      trackToolCall({ tool: "search_inbox", email, logger });

      const { limit } = input;
      let query = input.query ?? "";

      try {
        const page = decodeSearchInboxPageToken(
          input.pageToken,
          outlookSearchPageStateSchema,
        );
        const { pageToken, ...filters } = page ?? input;
        query = filters.query ?? "";
        const { fromEmail, readState, categoryName, folderName } = filters;

        const emailProvider = await createEmailProvider({
          emailAccountId,
          provider,
          logger,
        });
        const labelsPromise = getLabelsForSearchResults({
          emailProvider,
          logger,
        });
        const normalizedInput = normalizeOutlookSearchInput({
          query,
          fromEmail,
          readState,
          categoryName,
          folderName,
        });
        const searchResult = await runOutlookSearch({
          emailProvider,
          normalizedInput,
          limit,
          pageToken,
          logger,
        });

        if (!searchResult.result) {
          return buildMicrosoftSearchErrorResult({
            query,
            failures: searchResult.failures,
          });
        }

        const labels = await labelsPromise;

        return {
          ...formatSearchInboxResult({
            searchResult: searchResult.result,
            queryUsed: searchResult.queryUsed,
            labels,
            taxonomyNamesKey: "categoryNames",
            isContinuation: Boolean(pageToken),
          }),
          nextPageToken: encodeSearchInboxPageToken(
            { query, fromEmail, readState, categoryName, folderName },
            searchResult.result.nextPageToken,
          ),
          ...(searchResult.exactCount !== undefined && {
            exactCount: searchResult.exactCount,
          }),
          ...(searchResult.countError && {
            countError: searchResult.countError,
          }),
        };
      } catch (error) {
        return buildMicrosoftSearchErrorResult({
          query,
          failures: [{ query, error }],
        });
      }
    },
  });

const searchInboxTools = {
  google: gmailSearchInboxTool,
  microsoft: outlookSearchInboxTool,
};

export const searchInboxTool = (options: InboxToolOptions) =>
  resolveProviderToolFactory(options.provider, searchInboxTools)(options);

export type SearchInboxTool = InferUITool<ReturnType<typeof searchInboxTool>>;

const readEmailInputSchema = z.object({
  messageId: z
    .string()
    .trim()
    .min(1)
    .describe(
      "The message ID to read. Use a messageId returned by searchInbox.",
    ),
});

export const readEmailTool = ({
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
    description: `Read a message (up to 4000 characters) and recent thread excerpts including sent replies, excluding drafts. Use a messageId from searchInbox for details or before claiming a reply is outstanding. For reply status, look for an answer after the request. If none is confirmed, search sent mail yourself (${isGoogleProvider(provider) ? "Gmail: in:sent" : "Outlook: set folderName to the mailbox’s Sent Items folder"}, not just a recipient filter). Report one outcome: answered if a later message resolves the request, apparently open if both checks succeeded with no answer, or unverified if a check failed or was incomplete. Never infer an obligation from a failed search. If a later message resolves the request, do not suggest or offer another reply. sent:null means the author is unverified. Explain that a copied answer may come from the user's alias.`,
    inputSchema: readEmailInputSchema,
    execute: async ({ messageId }, { abortSignal }) => {
      trackToolCall({ tool: "read_email", email, logger });

      try {
        const emailProvider = await createEmailProvider({
          emailAccountId,
          provider,
          logger,
        });

        const message = await emailProvider.getMessage(messageId);
        const emailForLLM = getEmailForLLM(message, { maxLength: 4000 });

        return {
          messageId: message.id,
          threadId: message.threadId,
          thread: await readThreadContext({
            email,
            emailProvider,
            message,
            logger,
            abortSignal,
          }),
          externalUrl: message.externalUrl,
          from: emailForLLM.from,
          to: emailForLLM.to,
          cc: emailForLLM.cc,
          replyTo: emailForLLM.replyTo,
          subject: emailForLLM.subject,
          content: emailForLLM.content,
          date: message.internalDate
            ? emailForLLM.date?.toISOString()
            : message.date,
          attachments: emailForLLM.attachments,
        };
      } catch (error) {
        logger.error("Failed to read email", { error });
        return { error: "Failed to read email" };
      }
    },
  });

export type ReadEmailTool = InferUITool<ReturnType<typeof readEmailTool>>;

const readAttachmentInputSchema = z.object({
  messageId: z
    .string()
    .describe(
      "The message ID containing the attachment (from readEmail results)",
    ),
  attachmentId: z
    .string()
    .describe("The attachment ID from readEmail attachment metadata"),
  mimeType: z
    .string()
    .optional()
    .describe("MIME type from readEmail attachment metadata"),
  filename: z
    .string()
    .optional()
    .describe("Filename from readEmail attachment metadata"),
});

export const readAttachmentTool = ({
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
      "Read the text content of an email attachment. First call readEmail for the message and use its attachment metadata; do not guess attachment IDs. Supports PDF, DOCX, plain text, CSV, and HTML. Returns metadata only for binary files (images, etc.).",
    inputSchema: readAttachmentInputSchema,
    execute: async ({
      messageId,
      attachmentId,
      mimeType: inputMimeType,
      filename: inputFilename,
    }) => {
      trackToolCall({ tool: "read_attachment", email, logger });

      try {
        const emailProvider = await createEmailProvider({
          emailAccountId,
          provider,
          logger,
        });

        let resolvedMimeType = inputMimeType;
        let resolvedFilename = inputFilename;

        if (!resolvedMimeType || !resolvedFilename) {
          try {
            const message = await emailProvider.getMessage(messageId);
            const matchedAttachment = message.attachments?.find(
              (attachment) => attachment.attachmentId === attachmentId,
            );

            resolvedMimeType ??= matchedAttachment?.mimeType ?? undefined;
            resolvedFilename ??= matchedAttachment?.filename ?? undefined;
          } catch (error) {
            logger.warn("Failed to load attachment metadata from message", {
              error,
            });
          }
        }

        resolvedMimeType ??= "application/octet-stream";
        resolvedFilename ??= "unknown";

        if (!isExtractableMimeType(resolvedMimeType)) {
          return {
            filename: resolvedFilename,
            mimeType: resolvedMimeType,
            contentAvailable: false,
            message:
              "This attachment type cannot be read as text. Only PDF, DOCX, plain text, CSV, and HTML are supported.",
          };
        }

        const attachment = await emailProvider.getAttachment(
          messageId,
          attachmentId,
        );

        const buffer = Buffer.from(attachment.data, "base64");

        const extracted = await extractAttachmentText(
          buffer,
          resolvedMimeType,
          logger,
        );

        if (!extracted) {
          return {
            filename: resolvedFilename,
            mimeType: resolvedMimeType,
            size: attachment.size,
            contentAvailable: false,
            message: "Failed to extract text from this attachment.",
          };
        }

        return {
          filename: resolvedFilename,
          mimeType: resolvedMimeType,
          size: attachment.size,
          contentAvailable: true,
          content: extracted.text,
          truncated: extracted.truncated,
        };
      } catch (error) {
        logger.error("Failed to read attachment", { error });
        return { error: "Failed to read attachment" };
      }
    },
  });

export type ReadAttachmentTool = InferUITool<
  ReturnType<typeof readAttachmentTool>
>;

const threadIdsSchema = z
  .array(z.string())
  .min(1)
  .max(100)
  .transform((ids) => [...new Set(ids)]);

const SENDER_EMAILS_HINT =
  "No sender-level action was taken. If you only meant the emails already shown, use archive_threads with threadIds instead.";

const senderEmailsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(3, `must be a sender email address. ${SENDER_EMAILS_HINT}`),
  )
  .min(1, `must list at least one sender. ${SENDER_EMAILS_HINT}`)
  .max(100)
  .transform((emails) => [...new Set(emails)]);

const outlookManageInboxActions = [
  "archive_threads",
  "trash_threads",
  "delete_drafts",
  "categorize_threads",
  "remove_category_threads",
  "mark_read_threads",
  "bulk_archive_senders",
  "unsubscribe_senders",
] as const;

const outlookManageInboxInputSchema = z
  .strictObject({
    action: z
      .enum(outlookManageInboxActions)
      .describe(
        "Outlook inbox action. archive_threads archives selected threads; trash_threads asks the user to confirm moving selected threads to trash; delete_drafts asks the user to confirm deleting only the unsent drafts in selected threads, keeping sent and received messages (search the Drafts folder with folderName to find them); categorize_threads applies an existing category; remove_category_threads removes one; mark_read_threads sets read state; bulk_archive_senders archives all mail from senders; unsubscribe_senders unsubscribes and archives.",
      ),
    threadIds: threadIdsSchema
      .optional()
      .describe(
        "Required for thread actions. Use IDs from searchInbox results or IDs the user already provided; omit for sender-wide actions.",
      ),
    categoryName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Exact Outlook category name. Required for categorize_threads and remove_category_threads; optional for archive_threads; omit for other actions.",
      ),
    read: z
      .boolean()
      .optional()
      .describe(
        "Required for mark_read_threads: true marks read and false marks unread. Omit for other actions.",
      ),
    fromEmails: senderEmailsSchema
      .optional()
      .describe(
        "Required for bulk_archive_senders and unsubscribe_senders. These actions affect all mail from each sender; omit for thread actions.",
      ),
  })
  .superRefine((input, context) =>
    validateManageInboxInput(input, context, {
      taxonomyField: "categoryName",
      taxonomyActions: ["categorize_threads", "remove_category_threads"],
    }),
  )
  .describe("Outlook inbox action input.");

const gmailManageInboxInputSchema = z
  .strictObject({
    action: z
      .enum(manageInboxActions)
      .describe(
        "Gmail inbox action. archive_threads archives selected threads; trash_threads asks the user to confirm moving selected threads to trash; delete_drafts asks the user to confirm deleting only the unsent drafts in selected threads, keeping sent and received messages (search with in:drafts to find them); label_threads applies an existing label; remove_label_threads removes one; mark_read_threads sets read state; bulk_archive_senders archives all mail from senders; unsubscribe_senders unsubscribes and archives.",
      ),
    threadIds: threadIdsSchema
      .optional()
      .describe(
        "Required for thread actions. Use IDs from searchInbox results or IDs the user already provided; omit for sender-wide actions.",
      ),
    labelName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Exact Gmail label name. Required for label_threads and remove_label_threads; optional for archive_threads; omit for other actions.",
      ),
    read: z
      .boolean()
      .optional()
      .describe(
        "Required for mark_read_threads: true marks read and false marks unread. Omit for other actions.",
      ),
    fromEmails: senderEmailsSchema
      .optional()
      .describe(
        "Required for bulk_archive_senders and unsubscribe_senders. These actions affect all mail from each sender; omit for thread actions.",
      ),
  })
  .superRefine((input, context) =>
    validateManageInboxInput(input, context, {
      taxonomyField: "labelName",
      taxonomyActions: ["label_threads", "remove_label_threads"],
    }),
  )
  .describe("Gmail inbox action input.");

type ManageInboxTaxonomyConfig = {
  labelResolutionFallbackError: string;
  missingLabelError: (name: string, action: ManageInboxAction) => string;
  resultKeys: {
    id: "categoryId" | "labelId";
    name: "categoryName" | "labelName";
  };
};

const outlookManageInboxTool = (options: InboxToolOptions) =>
  buildManageInboxTool({
    options,
    inputSchema: outlookManageInboxInputSchema,
    normalizeInput: normalizeOutlookManageInboxInput,
    taxonomy: {
      labelResolutionFallbackError: "Failed to resolve category",
      missingLabelError: (name, action) =>
        action === "remove_label_threads"
          ? `Category "${name}" does not exist, so no category was removed.`
          : `Category "${name}" does not exist. Use createOrGetCategory first if you want to create it.`,
      resultKeys: {
        id: "categoryId",
        name: "categoryName",
      },
    },
  });

const gmailManageInboxTool = (options: InboxToolOptions) =>
  buildManageInboxTool({
    options,
    inputSchema: gmailManageInboxInputSchema,
    normalizeInput: normalizeGmailManageInboxInput,
    taxonomy: {
      labelResolutionFallbackError: "Failed to resolve label",
      missingLabelError: (name, action) =>
        action === "remove_label_threads"
          ? `Label "${name}" does not exist, so no label was removed.`
          : `Label "${name}" does not exist. Use createOrGetLabel first if you want to create it.`,
      resultKeys: {
        id: "labelId",
        name: "labelName",
      },
    },
  });

const manageInboxTools = {
  google: gmailManageInboxTool,
  microsoft: outlookManageInboxTool,
};

export const manageInboxTool = (options: InboxToolOptions) =>
  resolveProviderToolFactory(options.provider, manageInboxTools)(options);

const buildManageInboxTool = ({
  options,
  inputSchema,
  normalizeInput,
  taxonomy,
}: {
  options: InboxToolOptions;
  inputSchema: z.ZodType;
  normalizeInput: (
    input: Record<string, unknown>,
  ) => NormalizedManageInboxInput;
  taxonomy: ManageInboxTaxonomyConfig;
}) => {
  const { email, emailAccountId, provider, logger, chatId, responseSurface } =
    options;

  const withChatTotals = async <T extends object>(
    result: T,
    counts: ChatActionTotals,
  ) => {
    if (!chatId) return result;
    try {
      const totalsInThisChat = await addChatActionTotals({ chatId, counts });
      return { ...result, totalsInThisChat };
    } catch (error) {
      logger.error("Failed to update chat action totals", { error });
      return result;
    }
  };

  // Provider pushes miss some of these changes, so open mail views would
  // otherwise keep showing the old state until their next idle sync.
  const refreshOpenMailViews = async (changedCount: number) => {
    if (changedCount > 0)
      await notifyMailboxChanged({ emailAccountId, logger });
  };

  return tool({
    description:
      "Run inbox actions on threads or senders. For emails already shown or found in this turn, prefer thread actions with threadIds. Use archive_threads for ordinary inbox cleanup; only use trash_threads when the user explicitly asks to delete or trash. Use delete_drafts when the user asks to delete drafts. Do not widen a limited thread-level request into sender-wide cleanup. Only use sender-wide cleanup with fromEmails when the user clearly wants all mail from that sender, and get confirmation before doing broad sender-wide cleanup. Only use unsubscribe_senders for an explicit unsubscribe request.",
    inputSchema,
    execute: async (input) => {
      trackToolCall({ tool: "manage_inbox", email, logger });

      const parsedInput = normalizeInput(input as Record<string, unknown>);
      const { action, labelName, originalAction } = parsedInput;
      const isSenderAction = requiresSenderEmails(action);

      // Chat never removes mail on its own: the user confirms on a card first.
      if (action === "trash_threads" || action === "delete_drafts") {
        const isTrash = action === "trash_threads";
        if (responseSurface === "messaging") {
          return {
            error: isTrash
              ? "Nothing was trashed. Trashing needs a confirmation that is only available in the Inbox Zero web app."
              : "No drafts were deleted. Deleting drafts needs a confirmation that is only available in the Inbox Zero web app.",
          };
        }
        const threadIds = parsedInput.threadIds!;
        return {
          success: true,
          action: originalAction,
          actionType: action,
          requiresConfirmation: true as const,
          confirmationState: "pending" as const,
          requestedCount: threadIds.length,
          pendingAction: { threadIds },
          nextStep: isTrash
            ? "Nothing is trashed yet. The user confirms on the card before anything moves to trash."
            : "No drafts are deleted yet. The user confirms on the card before any draft is deleted.",
        };
      }

      try {
        const emailProvider = await createEmailProvider({
          emailAccountId,
          provider,
          logger,
        });

        if (isSenderAction) {
          const normalizedFromEmails = normalizeSenderEmails(
            parsedInput.fromEmails ?? [],
          );
          if (!normalizedFromEmails.length) {
            return {
              error:
                'No sender-level action was taken. "fromEmails" is required for bulk_archive_senders and unsubscribe_senders. If you only meant the emails already shown, use archive_threads with threadIds instead.',
            };
          }

          if (action === "unsubscribe_senders") {
            const unsubscribeResults = await runSenderUnsubscribeActions({
              fromEmails: normalizedFromEmails,
              emailProvider,
              emailAccountId,
              logger,
            });
            const successfulSenders = unsubscribeResults
              .filter((result) => result.success)
              .map((result) => result.senderEmail);
            const failedResults = unsubscribeResults.filter(
              (result) => !result.success,
            );
            const failedSenders = failedResults.map(
              (result) => result.senderEmail,
            );
            const failedSenderDetails = failedResults.map((result) => ({
              senderEmail: result.senderEmail,
              reason: result.unsubscribe.reason ?? null,
              detail: formatUnsubscribeFailureDetail(result.unsubscribe),
              ...(result.unsubscribe.statusCode !== undefined
                ? { statusCode: result.unsubscribe.statusCode }
                : {}),
              ...(result.unsubscribe.method
                ? { method: result.unsubscribe.method }
                : {}),
            }));
            const successCount = successfulSenders.length;
            const autoUnsubscribeCount = unsubscribeResults.filter(
              (result) => result.success && result.unsubscribe.success,
            ).length;
            const autoUnsubscribeAttemptedCount = unsubscribeResults.filter(
              (result) => result.unsubscribe.attempted,
            ).length;

            const archivedMessagesCount =
              await emailProvider.bulkArchiveFromSenders(
                normalizedFromEmails,
                email,
                emailAccountId,
              );
            await refreshOpenMailViews(archivedMessagesCount);

            const failureMessage = formatUnsubscribeFailureSummary(
              failedSenderDetails,
              archivedMessagesCount,
            );

            return withChatTotals(
              {
                success: failedSenders.length === 0,
                action: originalAction,
                sendersCount: normalizedFromEmails.length,
                archivedMessagesCount,
                senders: normalizedFromEmails,
                unsubscribedSenders: successfulSenders,
                archiveAttemptedSenders: normalizedFromEmails,
                successCount,
                failedCount: failedSenders.length,
                failedSenders,
                failedSenderDetails,
                autoUnsubscribeCount,
                autoUnsubscribeAttemptedCount,
                ...(failureMessage ? { message: failureMessage } : {}),
              },
              {
                senders_unsubscribed: successCount,
                sender_messages_archived: archivedMessagesCount,
              },
            );
          }

          const archivedMessagesCount =
            await emailProvider.bulkArchiveFromSenders(
              normalizedFromEmails,
              email,
              emailAccountId,
            );
          await refreshOpenMailViews(archivedMessagesCount);

          return withChatTotals(
            {
              success: true,
              action: originalAction,
              sendersCount: normalizedFromEmails.length,
              archivedMessagesCount,
              senders: normalizedFromEmails,
            },
            { sender_messages_archived: archivedMessagesCount },
          );
        }

        const threadIds = parsedInput.threadIds!;

        const resolvedArchiveLabel =
          action === "archive_threads"
            ? await resolveLabelNameAndId({ emailProvider, label: labelName })
            : null;
        const resolvedArchiveLabelId =
          resolvedArchiveLabel?.labelId ?? undefined;
        let resolvedThreadLabel: Awaited<
          ReturnType<typeof resolveThreadLabel>
        > | null = null;

        if (isThreadLabelAction(action)) {
          try {
            resolvedThreadLabel = await resolveThreadLabel({
              emailProvider,
              labelName: labelName!,
              action,
              matchNestedLabels: isGoogleProvider(provider),
              missingLabelError: taxonomy.missingLabelError,
            });
          } catch (error) {
            logger.warn("Failed to resolve label for thread action", {
              error,
              labelName,
            });
            return hideToolErrorFromUser({
              error:
                error instanceof Error
                  ? error.message
                  : taxonomy.labelResolutionFallbackError,
            });
          }
        }

        const threadActionResults = await runThreadActionsInParallel({
          threadIds,
          emailProvider,
          concurrency: THREAD_ACTION_CONCURRENCY,
          runAction: async (threadId) => {
            if (action === "archive_threads") {
              await emailProvider.archiveThreadWithLabel(
                threadId,
                email,
                resolvedArchiveLabelId,
              );
            } else if (action === "label_threads") {
              await applyLabelToThread({
                emailProvider,
                threadId,
                labelId: resolvedThreadLabel!.labelId,
                labelName: resolvedThreadLabel!.labelName,
              });
            } else if (action === "remove_label_threads") {
              await emailProvider.removeThreadLabel(
                threadId,
                resolvedThreadLabel!.labelId,
              );
            } else {
              await emailProvider.markReadThread(
                threadId,
                parsedInput.read ?? true,
              );
            }
          },
        });

        const failedThreadIds = threadActionResults
          .filter((result) => !result.success)
          .map((result) => result.threadId);
        const successCount =
          threadActionResults.length - failedThreadIds.length;
        await refreshOpenMailViews(successCount);

        return withChatTotals(
          {
            success: failedThreadIds.length === 0,
            action: originalAction,
            requestedCount: threadIds.length,
            successCount,
            failedCount: failedThreadIds.length,
            failedThreadIds,
            ...(resolvedThreadLabel && {
              [taxonomy.resultKeys.id]: resolvedThreadLabel.labelId,
              [taxonomy.resultKeys.name]: resolvedThreadLabel.labelName,
            }),
          },
          {
            [getThreadActionTotalKey(action, parsedInput.read)]: successCount,
          },
        );
      } catch (error) {
        logger.error("Failed to run inbox action", { error });
        return { error: "Failed to update emails" };
      }
    },
  });
};

export type ManageInboxTool = InferUITool<ReturnType<typeof manageInboxTool>>;

export const sendEmailTool = ({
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
      "Prepare a new email to send. This does NOT send immediately — it returns a confirmation payload for the user to approve.",
    inputSchema: sendEmailToolInputSchema,
    execute: async (input) => {
      trackToolCall({ tool: "send_email", email, logger });

      try {
        const from =
          (await getFormattedSenderAddress({
            emailAccountId,
            fallbackEmail: email,
          })) || email;
        return createPendingSendEmailOutput(
          input,
          from || null,
          provider,
          emailAccountId,
        );
      } catch (error) {
        logger.error("Failed to prepare email from chat", { error });
        return { error: "Failed to prepare email" };
      }
    },
  });

export type SendEmailTool = InferUITool<ReturnType<typeof sendEmailTool>>;

export const replyEmailTool = ({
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
      "Prepare a reply to an existing email by message ID. This does NOT send immediately — it returns a confirmation payload for the user to approve. Use the language of the email being replied to (new body, not quoted history), not the chat language, unless the user explicitly requests another language. Do not recreate replies with sendEmail.",
    inputSchema: replyEmailToolInputSchema,
    execute: async (input) => {
      trackToolCall({ tool: "reply_email", email, logger });

      try {
        const emailProvider = await createEmailProvider({
          emailAccountId,
          provider,
          logger,
        });
        const message = await emailProvider.getMessage(input.messageId);
        const sendAsAliases = input.replyAll
          ? await tryGetSendAsEmails({
              provider: emailProvider,
              userEmail: email,
              logger,
            })
          : null;
        const resolvedCc = resolveReplyCc({
          message,
          replyAll: Boolean(input.replyAll),
          explicitCc: input.cc,
          userEmails: [email, ...(sendAsAliases ?? [])],
        });

        return createPendingReplyEmailOutput(
          input,
          message,
          emailAccountId,
          resolvedCc,
        );
      } catch (error) {
        logger.error("Failed to prepare reply from chat", { error });
        return { error: "Failed to prepare reply" };
      }
    },
  });

export type ReplyEmailTool = InferUITool<ReturnType<typeof replyEmailTool>>;

export const forwardEmailTool = ({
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
      "Prepare a forward for an existing email by message ID. This does NOT send immediately — it returns a confirmation payload for the user to approve. Use the forwarded email's language (new body, not quoted history) for any added note, not the chat language, unless the user explicitly requests another language. Do not recreate forwards with sendEmail.",
    inputSchema: forwardEmailToolInputSchema,
    execute: async (input) => {
      trackToolCall({ tool: "forward_email", email, logger });

      try {
        const emailProvider = await createEmailProvider({
          emailAccountId,
          provider,
          logger,
        });
        const message = await emailProvider.getMessage(input.messageId);
        return createPendingForwardEmailOutput(input, message, emailAccountId);
      } catch (error) {
        logger.error("Failed to prepare email forward from chat", { error });
        return { error: "Failed to prepare email forward" };
      }
    },
  });

export type ForwardEmailTool = InferUITool<ReturnType<typeof forwardEmailTool>>;

async function trackToolCall({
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

async function listLabelNames({
  emailAccountId,
  provider,
  logger,
}: {
  emailAccountId: string;
  provider: string;
  logger: Logger;
}) {
  try {
    const emailProvider = await createEmailProvider({
      emailAccountId,
      provider,
      logger,
    });
    const labels = await emailProvider.getLabels();
    return labels.map((label) => label.name).filter(Boolean);
  } catch (error) {
    logger.warn("Failed to load label names", { error });
    return [];
  }
}

type PendingEmailActionType = "send_email" | "reply_email" | "forward_email";

function createPendingSendEmailOutput(
  input: z.infer<typeof sendEmailToolInputSchema>,
  from: string | null,
  provider: string,
  emailAccountId: string,
) {
  return {
    success: true,
    emailAccountId,
    actionType: "send_email" as PendingEmailActionType,
    requiresConfirmation: true,
    confirmationState: "pending" as const,
    provider,
    pendingAction: {
      to: input.to,
      cc: input.cc || null,
      bcc: input.bcc || null,
      subject: input.subject,
      messageHtml: input.messageHtml,
      from,
    },
  };
}

function createPendingReplyEmailOutput(
  input: z.infer<typeof replyEmailToolInputSchema>,
  message: ParsedMessage,
  emailAccountId: string,
  resolvedCc?: string | null,
) {
  return {
    success: true,
    emailAccountId,
    actionType: "reply_email" as PendingEmailActionType,
    requiresConfirmation: true,
    confirmationState: "pending" as const,
    pendingAction: {
      messageId: input.messageId,
      content: input.content,
      ...(resolvedCc ? { cc: resolvedCc } : {}),
      ...(input.bcc ? { bcc: input.bcc } : {}),
      ...(input.replyAll ? { replyAll: true } : {}),
    },
    reference: {
      messageId: message.id,
      threadId: message.threadId,
      from: message.headers.from,
      subject: message.subject || message.headers.subject,
    },
  };
}

function createPendingForwardEmailOutput(
  input: z.infer<typeof forwardEmailToolInputSchema>,
  message: ParsedMessage,
  emailAccountId: string,
) {
  return {
    success: true,
    emailAccountId,
    actionType: "forward_email" as PendingEmailActionType,
    requiresConfirmation: true,
    confirmationState: "pending" as const,
    pendingAction: {
      messageId: input.messageId,
      to: input.to,
      cc: input.cc || null,
      bcc: input.bcc || null,
      content: input.content || null,
    },
    reference: {
      messageId: message.id,
      threadId: message.threadId,
      from: message.headers.from,
      subject: message.subject || message.headers.subject,
    },
  };
}

async function getLabelsForSearchResults({
  emailProvider,
  logger,
}: {
  emailProvider: EmailProvider;
  logger: Logger;
}) {
  return emailProvider.getLabels({ includeHidden: true }).catch((error) => {
    logger.warn("Failed to load labels for search results", { error });
    return null;
  });
}

type SearchMessagesResult = Awaited<
  ReturnType<EmailProvider["searchMessages"]>
>;

// The model often sends only the token for the next page, so the token carries
// the original search; continuation pages must re-apply the same filters. Bare
// provider tokens are rejected because they would continue without them.
function encodeSearchInboxPageToken(
  search: Record<string, unknown>,
  providerPageToken: string | undefined,
) {
  if (!providerPageToken) return;

  return `${SEARCH_INBOX_PAGE_TOKEN_PREFIX}${Buffer.from(
    JSON.stringify({ ...search, pageToken: providerPageToken }),
  ).toString("base64url")}`;
}

function decodeSearchInboxPageToken<T extends z.ZodType>(
  pageToken: string | null | undefined,
  schema: T,
): z.infer<T> | undefined {
  if (!pageToken) return;

  try {
    if (!pageToken.startsWith(SEARCH_INBOX_PAGE_TOKEN_PREFIX)) {
      throw new Error("Not a searchInbox page token");
    }
    const encoded = pageToken.slice(SEARCH_INBOX_PAGE_TOKEN_PREFIX.length);
    return schema.parse(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
    );
  } catch {
    throw new Error(
      "Invalid page token. Run the search again without a pageToken.",
    );
  }
}

function formatSearchInboxResult({
  searchResult,
  queryUsed,
  labels,
  taxonomyNamesKey,
  isContinuation,
}: {
  searchResult: SearchMessagesResult;
  queryUsed: string;
  labels: Array<{ id: string; name: string }> | null;
  taxonomyNamesKey: "categoryNames" | "labelNames";
  isContinuation: boolean;
}) {
  const labelsById = createLabelLookupMap(labels ?? []);
  const items = searchResult.messages.map((message) =>
    mapMessageForSearchResult(message, labelsById, taxonomyNamesKey),
  );

  // An empty search often means the user's term names one of their own labels
  // or categories rather than text in the messages, so give the model the
  // names it can filter by instead of leaving it to guess.
  // Only a first page can show the search matched nothing, and the hint is
  // omitted when labels failed to load so it never reads as "no labels".
  const noMatches =
    items.length === 0 &&
    !searchResult.nextPageToken &&
    !isContinuation &&
    labels !== null;

  return {
    queryUsed,
    totalReturned: items.length,
    ...(typeof searchResult.resultSizeEstimate === "number"
      ? { resultSizeEstimate: searchResult.resultSizeEstimate }
      : {}),
    nextPageToken: searchResult.nextPageToken,
    hasMore: Boolean(searchResult.nextPageToken),
    summary: summarizeSearchResults(items),
    messages: items,
    ...(noMatches && {
      [taxonomyNamesKey === "categoryNames"
        ? "availableCategoryNames"
        : "availableLabelNames"]: getUserLabelNames(labels ?? []),
    }),
  };
}

function getUserLabelNames(labels: Array<{ id: string; name: string }>) {
  return labels
    .filter((label) => !SYSTEM_LABEL_ID_PATTERN.test(label.id))
    .map((label) => label.name)
    .slice(0, MAX_AVAILABLE_LABEL_NAMES);
}

const SYSTEM_LABEL_ID_PATTERN = /^[A-Z_]+$/;
const MAX_AVAILABLE_LABEL_NAMES = 50;

function mapMessageForSearchResult(
  message: ParsedMessage,
  labelsById: Map<string, string>,
  taxonomyNamesKey: "categoryNames" | "labelNames",
) {
  const labelIds = message.labelIds || [];
  const labelNames = labelIds.map(
    (labelId) => labelsById.get(labelId.toLowerCase()) || labelId,
  );
  const category = inferConversationCategory(labelNames);
  const isUnread = labelIds.some(
    (labelId) => labelId.toLowerCase() === "unread",
  );

  return {
    messageId: message.id,
    threadId: message.threadId,
    externalUrl: message.externalUrl,
    cardRef: getCardRef(message),
    subject: message.subject,
    from: message.headers.from,
    to: message.headers.to,
    snippet: message.snippet,
    date: message.date,
    [taxonomyNamesKey]: labelNames,
    category,
    isUnread,
    hasAttachments: Boolean(message.attachments?.length),
  };
}

type ConversationCategory =
  | "to_reply"
  | "awaiting_reply"
  | "fyi"
  | "actioned"
  | "uncategorized";

function inferConversationCategory(labelNames: string[]): ConversationCategory {
  const normalized = new Set(
    labelNames.map((labelName) => labelName.trim().toLowerCase()),
  );

  if (normalized.has(getRuleLabel(SystemType.TO_REPLY).toLowerCase()))
    return "to_reply";
  if (normalized.has(getRuleLabel(SystemType.AWAITING_REPLY).toLowerCase()))
    return "awaiting_reply";
  if (normalized.has(getRuleLabel(SystemType.FYI).toLowerCase())) return "fyi";
  if (normalized.has(getRuleLabel(SystemType.ACTIONED).toLowerCase()))
    return "actioned";
  return "uncategorized";
}

function summarizeSearchResults(
  items: Array<{
    category: ConversationCategory;
    isUnread: boolean;
  }>,
) {
  return items.reduce(
    (acc, item) => {
      acc.total += 1;
      if (item.isUnread) acc.unread += 1;
      acc.byCategory[item.category] += 1;
      return acc;
    },
    {
      total: 0,
      unread: 0,
      byCategory: {
        to_reply: 0,
        awaiting_reply: 0,
        fyi: 0,
        actioned: 0,
        uncategorized: 0,
      },
    },
  );
}

function createLabelLookupMap(labels: Array<{ id: string; name: string }>) {
  const labelsById = new Map(
    labels.map((label) => [label.id.toLowerCase(), label.name]),
  );

  if (labelsById.size > 0) return labelsById;

  const toReplyLabel = getRuleLabel(SystemType.TO_REPLY);
  const awaitingReplyLabel = getRuleLabel(SystemType.AWAITING_REPLY);
  const fyiLabel = getRuleLabel(SystemType.FYI);
  const actionedLabel = getRuleLabel(SystemType.ACTIONED);

  return new Map([
    [toReplyLabel.toLowerCase(), toReplyLabel],
    [awaitingReplyLabel.toLowerCase(), awaitingReplyLabel],
    [fyiLabel.toLowerCase(), fyiLabel],
    [actionedLabel.toLowerCase(), actionedLabel],
    ["to_reply", toReplyLabel],
    ["awaiting_reply", awaitingReplyLabel],
    ["fyi", fyiLabel],
    ["actioned", actionedLabel],
    ["inbox", "Inbox"],
    ["unread", "Unread"],
  ] as const);
}

export async function trashChatThreads({
  emailProvider,
  threadIds,
  email,
}: {
  emailProvider: EmailProvider;
  threadIds: string[];
  email: string;
}) {
  const results = await runThreadActionsInParallel({
    threadIds,
    emailProvider,
    concurrency: THREAD_ACTION_CONCURRENCY,
    runAction: (threadId) => emailProvider.trashThread(threadId, email, "user"),
  });
  const failedThreadIds = results
    .filter((result) => !result.success)
    .map((result) => result.threadId);
  return {
    successCount: results.length - failedThreadIds.length,
    failedThreadIds,
  };
}

export async function deleteChatDrafts({
  emailProvider,
  threadIds,
}: {
  emailProvider: EmailProvider;
  threadIds: string[];
}) {
  let deletedDraftCount = 0;
  const results = await runThreadActionsInParallel({
    threadIds,
    emailProvider,
    concurrency: THREAD_ACTION_CONCURRENCY,
    runAction: async (threadId) => {
      const thread = await emailProvider.getThread(threadId, {
        includeDrafts: true,
        complete: true,
      });
      const drafts = thread.messages.filter((message) =>
        message.labelIds?.includes("DRAFT"),
      );
      // A thread with no drafts left is already in the requested state, which
      // also lets a retry succeed after an earlier attempt deleted them.
      let failedDraftCount = 0;
      for (const draft of drafts) {
        const deleted = await deleteDraftForMessage(emailProvider, draft.id);
        if (deleted) deletedDraftCount += 1;
        else failedDraftCount += 1;
      }
      if (failedDraftCount) throw new Error("Some drafts were not deleted");
    },
  });
  const failedThreadIds = results
    .filter((result) => !result.success)
    .map((result) => result.threadId);
  return {
    successCount: results.length - failedThreadIds.length,
    failedThreadIds,
    deletedDraftCount,
  };
}

async function deleteDraftForMessage(
  emailProvider: EmailProvider,
  messageId: string,
) {
  try {
    const reference =
      await emailProvider.getDraftReferenceForMessage(messageId);
    if (!reference) return false;
    return await emailProvider.deleteDraft(reference.id, reference.version);
  } catch {
    return false;
  }
}

async function runThreadActionsInParallel({
  threadIds,
  concurrency,
  runAction,
  emailProvider,
}: {
  threadIds: string[];
  concurrency: number;
  runAction: (threadId: string) => Promise<void>;
  emailProvider: EmailProvider;
}) {
  const results = await runWithBoundedConcurrency({
    items: threadIds,
    concurrency,
    run: async (threadId) => {
      try {
        await runAction(threadId);
      } catch (error) {
        // Models often pass a message ID where a thread ID belongs.
        const resolvedThreadId = isThreadNotFoundError(error)
          ? await findThreadIdForMessageId(emailProvider, threadId)
          : null;
        if (!resolvedThreadId) throw error;
        await runAction(resolvedThreadId);
      }
    },
  });

  return results.map(({ item: threadId, result }) => ({
    threadId,
    success: result.status === "fulfilled",
  }));
}

async function findThreadIdForMessageId(
  emailProvider: EmailProvider,
  messageId: string,
) {
  try {
    const message = await emailProvider.getMessage(messageId);
    return message.threadId && message.threadId !== messageId
      ? message.threadId
      : null;
  } catch {
    return null;
  }
}

export async function resolveThreadLabel({
  emailProvider,
  labelName,
  action,
  matchNestedLabels,
  missingLabelError,
}: {
  emailProvider: EmailProvider;
  labelName: string;
  action: ManageInboxAction;
  matchNestedLabels: boolean;
  missingLabelError: (name: string, action: ManageInboxAction) => string;
}) {
  if (action === "label_threads" && isReservedReviewBypassLabel(labelName)) {
    throw new Error(
      `"${labelName}" is a reserved system label and cannot be applied via label actions.`,
    );
  }

  const existingLabel = await emailProvider.getLabelByName(labelName);

  if (existingLabel) {
    return {
      labelId: existingLabel.id,
      labelName: existingLabel.name,
    };
  }

  if (matchNestedLabels) {
    const labels = await emailProvider.getLabels({ includeHidden: true });
    const nestedMatches = findNestedLabelMatches({
      labels,
      name: labelName,
      getLabelName: (label) => label.name,
      normalize: normalizeLabelName,
    });

    if (nestedMatches.length === 1) {
      return {
        labelId: nestedMatches[0].id,
        labelName: nestedMatches[0].name,
      };
    }

    if (nestedMatches.length > 1) {
      const paths = nestedMatches
        .map((label) => JSON.stringify(label.name))
        .join(", ");
      throw new Error(
        `Multiple Gmail labels match "${labelName}": ${paths}. Use the full label path.`,
      );
    }
  }

  throw new Error(missingLabelError(labelName, action));
}

async function runSenderUnsubscribeActions({
  fromEmails,
  emailProvider,
  emailAccountId,
  logger,
}: {
  fromEmails: string[];
  emailProvider: EmailProvider;
  emailAccountId: string;
  logger: Logger;
}) {
  const BATCH_SIZE = 5;
  const results = await runWithBoundedConcurrency({
    items: fromEmails,
    concurrency: BATCH_SIZE,
    run: async (senderEmail) => {
      const { listUnsubscribeHeader, unsubscribeLink } =
        await getSenderUnsubscribeSource({
          senderEmail,
          emailProvider,
          logger,
        });

      return unsubscribeSenderAndMark({
        emailAccountId,
        senderEmail: senderEmail,
        listUnsubscribeHeader,
        unsubscribeLink,
        logger,
      });
    },
  });

  return results.map(({ item: senderEmail, result }) => {
    if (result.status === "fulfilled") {
      const unsubscribeSuccess = result.value.unsubscribe.success;
      return {
        senderEmail,
        success: unsubscribeSuccess,
        unsubscribe: result.value.unsubscribe,
      };
    }

    logger.warn("Sender unsubscribe action threw", { error: result.reason });
    logger.trace("Sender unsubscribe action threw for sender", { senderEmail });

    return {
      senderEmail,
      success: false,
      unsubscribe: {
        attempted: false,
        success: false,
        reason: "request_failed",
      } as AutomaticUnsubscribeResult,
    };
  });
}

function validateManageInboxInput(
  input: { action: string } & Partial<
    Record<
      "threadIds" | "labelName" | "categoryName" | "read" | "fromEmails",
      string | boolean | string[]
    >
  >,
  context: z.RefinementCtx,
  options: {
    taxonomyField: "labelName" | "categoryName";
    taxonomyActions: readonly string[];
  },
) {
  const { action } = input;
  const isSenderAction =
    action === "bulk_archive_senders" || action === "unsubscribe_senders";
  const requiredFields = new Set<
    "threadIds" | "labelName" | "categoryName" | "read" | "fromEmails"
  >(isSenderAction ? ["fromEmails"] : ["threadIds"]);
  if (options.taxonomyActions.includes(action)) {
    requiredFields.add(options.taxonomyField);
  }
  if (action === "mark_read_threads") requiredFields.add("read");

  for (const field of requiredFields) {
    if (input[field] === undefined) {
      context.addIssue({
        code: "custom",
        path: [field],
        message:
          field === "fromEmails"
            ? `is required for ${action}. ${SENDER_EMAILS_HINT}`
            : `is required for ${action}`,
      });
    }
  }
}

function hasOnlyValidRecipients(recipientList: string) {
  const recipients = splitRecipientList(recipientList);
  if (recipients.length === 0) return false;

  return recipients.every((recipient) =>
    Boolean(extractEmailAddress(recipient)),
  );
}

function normalizeSenderEmails(fromEmails: string[]) {
  return extractUniqueEmailAddresses(fromEmails);
}

type NormalizedManageInboxInput = {
  action: ManageInboxAction;
  originalAction: string;
  threadIds?: string[] | null;
  labelName?: string | null;
  read?: boolean | null;
  fromEmails?: string[] | null;
};

function normalizeGmailManageInboxInput(
  parsed: Record<string, unknown>,
): NormalizedManageInboxInput {
  const originalAction = parsed.action as string;
  return {
    action: originalAction as ManageInboxAction,
    originalAction,
    threadIds: parsed.threadIds as string[] | null | undefined,
    labelName: parsed.labelName as string | null | undefined,
    read: parsed.read as boolean | null | undefined,
    fromEmails: parsed.fromEmails as string[] | null | undefined,
  };
}

function normalizeOutlookManageInboxInput(
  parsed: Record<string, unknown>,
): NormalizedManageInboxInput {
  const originalAction = parsed.action as string;
  const action: ManageInboxAction =
    originalAction === "categorize_threads"
      ? "label_threads"
      : originalAction === "remove_category_threads"
        ? "remove_label_threads"
        : (originalAction as ManageInboxAction);

  return {
    action,
    originalAction,
    threadIds: parsed.threadIds as string[] | null | undefined,
    labelName: parsed.categoryName as string | null | undefined,
    read: parsed.read as boolean | null | undefined,
    fromEmails: parsed.fromEmails as string[] | null | undefined,
  };
}

function isThreadLabelAction(
  action: ManageInboxAction | undefined,
): action is "label_threads" | "remove_label_threads" {
  return action === "label_threads" || action === "remove_label_threads";
}

const THREAD_ACTION_CONCURRENCY = 3;

const MAX_ATTACHMENT_TEXT_LENGTH = 8000;

const EXTRACTABLE_MIME_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/csv",
  "text/html",
]);

function isExtractableMimeType(mimeType: string): boolean {
  return EXTRACTABLE_MIME_TYPES.has(mimeType);
}

async function extractAttachmentText(
  buffer: Buffer,
  mimeType: string,
  logger: Logger,
): Promise<{ text: string; truncated: boolean } | null> {
  if (
    mimeType === "application/pdf" ||
    mimeType ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mimeType === "text/plain"
  ) {
    const { extractTextFromDocument } = await import(
      "@/utils/drive/document-extraction"
    );
    const result = await extractTextFromDocument(buffer, mimeType, {
      maxLength: MAX_ATTACHMENT_TEXT_LENGTH,
      logger,
    });
    if (!result) return null;
    return { text: result.text, truncated: result.truncated };
  }

  if (mimeType === "text/csv") {
    const text = buffer.toString("utf-8");
    const truncated = text.length > MAX_ATTACHMENT_TEXT_LENGTH;
    return {
      text: truncated
        ? `${text.slice(0, MAX_ATTACHMENT_TEXT_LENGTH)}... (truncated)`
        : text,
      truncated,
    };
  }

  if (mimeType === "text/html") {
    const { htmlToText } = await import("html-to-text");
    const text = htmlToText(buffer.toString("utf-8"), {
      wordwrap: false,
      selectors: [{ selector: "img", format: "skip" }],
    });
    const truncated = text.length > MAX_ATTACHMENT_TEXT_LENGTH;
    return {
      text: truncated
        ? `${text.slice(0, MAX_ATTACHMENT_TEXT_LENGTH)}... (truncated)`
        : text,
      truncated,
    };
  }

  return { text: "", truncated: false };
}

function getThreadActionTotalKey(
  action: ManageInboxAction,
  read: boolean | null | undefined,
) {
  if (action === "mark_read_threads") {
    return read === false ? "threads_marked_unread" : "threads_marked_read";
  }

  return THREAD_ACTION_TOTAL_KEYS[action] ?? action;
}

const THREAD_ACTION_TOTAL_KEYS: Partial<Record<ManageInboxAction, string>> = {
  archive_threads: "threads_archived",
  trash_threads: "threads_trashed",
  label_threads: "threads_labeled",
  remove_label_threads: "threads_unlabeled",
};

async function readThreadContext({
  email,
  emailProvider,
  message,
  logger,
  abortSignal,
}: {
  email: string;
  emailProvider: EmailProvider;
  message: ParsedMessage;
  logger: Logger;
  abortSignal?: AbortSignal;
}) {
  try {
    const { messages } = await emailProvider.getThread(message.threadId, {
      complete: true,
      signal: abortSignal,
    });
    if (!messages.length) return { unavailable: true };
    const recent = messages.slice(-20);
    const aliases = await tryGetSendAsEmails({
      provider: emailProvider,
      userEmail: email,
      logger,
    });
    const userEmails = [email, ...(aliases ?? [])];
    return {
      omittedEarlierMessages: messages.length - recent.length,
      ...(aliases === null && {
        verificationRequired:
          "Aliases unavailable. Unverified messages may be from the user's aliases, including self-copies.",
      }),
      messages: recent.map((item) => {
        const excerpt = getEmailForLLM(item, { maxLength: 1000 });
        let sent: boolean | null = emailProvider.isSentMessage(item);
        const matchesSender = matchesUserAddress(item, userEmails);
        if (!sent && (matchesSender || aliases === null)) sent = null;
        return {
          messageId: item.id,
          sent,
          ...(sent === null &&
            aliases === null && {
              accountListedAsRecipient: [
                item.headers.to,
                item.headers.cc,
                item.headers.bcc,
              ].some((header) =>
                extractEmailAddresses(header ?? "").some(
                  (recipient) =>
                    recipient.toLowerCase() === email.toLowerCase(),
                ),
              ),
            }),
          ...(sent === null &&
            matchesSender && {
              verificationRequired:
                "The From address matches the user or an alias but does not prove the user sent this message.",
            }),
          from: excerpt.from,
          ...(sent === null && { to: excerpt.to?.slice(0, 300) }),
          date: item.internalDate ? excerpt.date?.toISOString() : item.date,
          content: item.id === message.id ? undefined : excerpt.content,
        };
      }),
    };
  } catch (error) {
    logger.warn("Could not load conversation for email", { error });
    return { unavailable: true };
  }
}

// Give the model a recognizable reference even when provider IDs share long prefixes.
function getCardRef(message: ParsedMessage) {
  const hint = [
    extractEmailAddress(message.headers.from).split("@")[1]?.split(".")[0],
    message.subject,
  ]
    .filter(Boolean)
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 32)
    .replace(/^-|-$/g, "");
  const suffix = createHash("sha256")
    .update(message.threadId)
    .digest("hex")
    .slice(0, 8);
  return `card-${hint || "email"}-${suffix}`;
}

function formatUnsubscribeFailureDetail(
  unsubscribe: AutomaticUnsubscribeResult,
): string {
  const httpSuffix =
    typeof unsubscribe.statusCode === "number" && unsubscribe.statusCode > 0
      ? ` (HTTP ${unsubscribe.statusCode})`
      : "";

  switch (unsubscribe.reason) {
    case "no_unsubscribe_url":
      return "No supported HTTP(S) unsubscribe link was found in recent emails from this sender; manual opt-out may be required.";
    case "unsafe_unsubscribe_url":
      return "The sender's unsubscribe link was blocked as unsafe.";
    case "needs_user":
      return "Requires manual opt-out on the sender's website (for example, login, CAPTCHA, or preference confirmation).";
    case "request_timeout":
      return "The sender's unsubscribe page timed out.";
    case "request_rejected":
      return `The sender's unsubscribe endpoint rejected the request${httpSuffix}.`;
    case "request_failed":
      return `Automatic unsubscribe request failed${httpSuffix}.`;
    default:
      return "Automatic unsubscribe did not succeed; manual opt-out may be required.";
  }
}

function formatUnsubscribeFailureSummary(
  failedSenderDetails: Array<{ senderEmail: string; detail: string }>,
  archivedMessagesCount: number | undefined,
): string | null {
  if (failedSenderDetails.length === 0) return null;

  const details = failedSenderDetails
    .map(({ senderEmail, detail }) => `${senderEmail}: ${detail}`)
    .join(" ");
  const archiveNote =
    typeof archivedMessagesCount === "number" && archivedMessagesCount > 0
      ? ` Existing messages were still archived (${archivedMessagesCount}).`
      : "";
  return `Could not automatically unsubscribe from ${failedSenderDetails.length} ${failedSenderDetails.length === 1 ? "sender" : "senders"}. ${details}${archiveNote}`;
}

function resolveReplyCc({
  message,
  replyAll,
  explicitCc,
  userEmails,
}: {
  message: ParsedMessage;
  replyAll: boolean;
  explicitCc?: string | null;
  userEmails: string[];
}): string | null {
  const autoCandidates: string[] = [];
  if (replyAll) {
    if (message.headers.to) {
      autoCandidates.push(...splitRecipientList(message.headers.to));
    }
    if (message.headers.cc) {
      autoCandidates.push(...splitRecipientList(message.headers.cc));
    }
  }
  const explicitCandidates = explicitCc ? splitRecipientList(explicitCc) : [];

  const primaryReplyTo = extractEmailAddress(
    message.headers["reply-to"] || message.headers.from || "",
  ).toLowerCase();
  const userEmailSet = new Set(
    userEmails.map((userEmail) => userEmail.toLowerCase()),
  );
  const seen = new Set<string>();
  const resolved: string[] = [];

  for (const recipient of autoCandidates) {
    const address = extractEmailAddress(recipient).toLowerCase();
    if (!address || !isValidEmail(address)) continue;
    if (address === primaryReplyTo) continue;
    if (userEmailSet.has(address)) continue;
    if (seen.has(address)) continue;
    seen.add(address);
    resolved.push(recipient);
  }

  for (const recipient of explicitCandidates) {
    const address = extractEmailAddress(recipient).toLowerCase();
    if (!address || !isValidEmail(address)) continue;
    if (address === primaryReplyTo) continue;
    if (seen.has(address)) continue;
    seen.add(address);
    resolved.push(recipient);
  }

  return resolved.length > 0 ? resolved.join(", ") : null;
}
