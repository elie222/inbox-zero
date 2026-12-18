import type { ProviderMailboxSearch } from "@/utils/email/types";
import { getBatchWithRetry } from "@/utils/gmail/batch-with-retry";
import {
  gmailInboxRefsQuery,
  type InboxMessageRefsPage,
  type InboxMessageRefsQuery,
  MAX_MESSAGE_REFS_PAGE_SIZE,
} from "@/utils/bulk-actions/message-refs";
import { getCompleteGmailThread } from "@/utils/gmail/thread";
import { planSenderImportanceFilters } from "@/utils/gmail/importance-filters";
import type { LocalMailSyncRequest } from "@/utils/actions/local-mail-sync.validation";
import type { LocalMailSyncResponse } from "@/utils/email/local-mail-sync-types";
import {
  captureGmailMailHistoryCursor,
  getGmailMailBackfillPage,
  getGmailMailChangesPage,
  hydrateGmailMailMessages,
} from "@/utils/gmail/local-mail-sync";
import {
  matchesCcFilter,
  matchesRecipientFilter,
  matchesSenderFilter,
  matchesSubjectFilter,
} from "@/utils/split-inbox/sender-filter";
import type { gmail_v1 } from "@googleapis/gmail";
import chunk from "lodash/chunk";
import type { Attachment as MailAttachment } from "nodemailer/lib/mailer";
import { mapWithConcurrency } from "@/utils/async";
import { toMailerAttachments } from "@/utils/types/mail";
import type { MessageWithPayload, ParsedMessage } from "@/utils/types";
import { parseMessage } from "@/utils/gmail/message";
import {
  getMessage,
  getMessages,
  getSentMessages,
  queryBatchMessages,
  hasPreviousCommunicationsWithSenderOrDomain,
} from "@/utils/gmail/message";
import {
  publishBulkActionToTinybird,
  updateEmailMessagesForSender,
} from "@/utils/email/bulk-action-tracking";
import {
  getLabels,
  getLabelById,
  createLabel,
  getOrCreateLabel,
  getOrCreateInboxZeroLabel,
  GmailLabel,
} from "@/utils/gmail/label";
import { labelVisibility, messageVisibility } from "@/utils/gmail/constants";
import {
  getGmailDefaultLabelColor,
  type InboxZeroLabel,
  type LabelColorName,
} from "@/utils/label";
import type { ThreadsQuery } from "@/utils/threads/validation";
import {
  getMessageByRfc822Id,
  getRawMessage,
  getRawMessagePrefix,
} from "@/utils/gmail/message";
import {
  buildMailMessage,
  draftEmail,
  getForwardedMessage,
  forwardEmail,
  replyToEmail,
  sendEmailWithPlainText,
  sendEmailWithHtml,
} from "@/utils/gmail/mail";
import { convertEmailHtmlToText } from "@/utils/mail";
import { buildThreadingHeaders } from "@/utils/email/threading";
import {
  archiveThread,
  labelMessage,
  labelThread,
  markReadThread,
  removeThreadLabel,
  returnSentConversationToInbox,
  unarchiveThread,
} from "@/utils/gmail/label";
import { getGmailMessageTimesFromSender } from "@/utils/gmail/message-times";
import { trashMessage, trashThread, untrashThread } from "@/utils/gmail/trash";
import { markNotSpam, markSpam } from "@/utils/gmail/spam";
import { handlePreviousDraftDeletion } from "@/utils/ai/choose-rule/draft-management";
import {
  getThreadMessages,
  getThreadsFromSenderWithSubject,
} from "@/utils/gmail/thread";
import { getMessagesBatch } from "@/utils/gmail/message";
import {
  getAccessTokenFromClient,
  getContactsClient,
} from "@/utils/gmail/client";
import { listContactPhotos, searchContacts } from "@/utils/gmail/contact";
import {
  getGmailAttachment,
  getGmailAttachmentStream,
} from "@/utils/gmail/attachment";
import {
  getThreadsBatch,
  getThreadsWithNextPageToken,
  queryIncludesSpamOrTrash,
} from "@/utils/gmail/thread";
import { decodeSnippet } from "@/utils/gmail/decode";
import {
  getDraft,
  getDraftIdForMessage,
  deleteDraft,
  sendDraft,
} from "@/utils/gmail/draft";
import {
  extractErrorInfo,
  isRetryableError,
  withGmailRetry,
} from "@/utils/gmail/retry";
import { getLatestNonDraftMessage } from "@/utils/email/latest-message";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import {
  getFiltersList,
  createFilter,
  deleteFilter,
  createAutoArchiveFilter,
  createBlockFilter,
  hasFilter,
} from "@/utils/gmail/filter";
import { watchGmail, unwatchGmail } from "@/utils/gmail/watch";
import type {
  EmailProvider,
  EmailThread,
  EmailLabel,
  EmailFilter,
  EmailSignature,
  SentMessagePage,
  BulkArchiveThread,
  BulkArchiveResult,
  EmailLabelColor,
  EmailLabelUpdate,
  GetThreadOptions,
  DraftAttachmentUploadStart,
} from "@/utils/email/types";
import type { DraftAttachmentMetadata } from "@/utils/actions/draft-attachments.validation";
import {
  buildGmailDraftUploadTemplate,
  getGmailDraftAttachments,
  getRequiredGmailDraftAttachments,
  rewriteGmailDraft,
  uploadGmailDraftMessage,
} from "@/utils/gmail/draft-attachments";
import { startGmailDraftUploadSession } from "@/utils/gmail/resumable-draft-upload";
import type { SendEmailBody } from "@/utils/types/mail";
import { createScopedLogger, type Logger } from "@/utils/logger";
import {
  getGmailSignatures,
  type GmailSignature,
} from "@/utils/gmail/signature-settings";
import {
  findReplySendAsAddress,
  formatSendAsAddress,
  type SendAsAddress,
} from "@/utils/email/send-as";
import { getForwardingAddresses } from "@/utils/gmail/settings";
import { withRateLimitRecording } from "@/utils/email/rate-limit";
import { shouldSkipAutoDraft } from "@/utils/auto-draft";
import { extractUniqueEmailAddresses } from "@/utils/email";
import { requireSentMessageId } from "@/utils/email/sent-message-id";
import { getGmailMailboxSyncPage } from "@/utils/gmail/mailbox-sync";
import { isGoogleOauthEmulationEnabled } from "@/utils/gmail/oauth";
import { findLabelByName } from "@/utils/label/find-label-by-name";
import { normalizeLabelName } from "@/utils/label/normalize-label-name";
import {
  getCachedGmailLabels,
  getCachedGmailSendAs,
  invalidateCachedGmailLabels,
  setCachedGmailLabels,
  setCachedGmailSendAs,
} from "@/utils/redis/gmail-metadata-cache";

const GMAIL_MESSAGE_WRITE_CONCURRENCY = 5;
const SENDER_ARCHIVE_PAGE_SIZE = 500;

export class GmailProvider implements EmailProvider {
  readonly name = "google";
  readonly localMailSyncStrategy = "account-history";
  private readonly client: gmail_v1.Gmail;
  private readonly logger: Logger;
  private readonly emailAccountId?: string;
  private labelsPromise?: Promise<gmail_v1.Schema$Label[]>;
  private sendAsPromise?: Promise<GmailSignature[]>;

  constructor(
    client: gmail_v1.Gmail,
    logger?: Logger,
    emailAccountId?: string,
  ) {
    this.client = client;
    this.emailAccountId = emailAccountId;
    this.logger = (logger || createScopedLogger("gmail-provider")).with({
      provider: "google",
    });
  }

  toJSON() {
    return { name: this.name, type: "GmailProvider" };
  }

  async countMessages({
    folderId,
    labelId,
  }: {
    folderId?: string;
    labelId?: string;
  }): Promise<number> {
    if (folderId) throw new Error("Gmail does not support mail folder scopes");
    return this.withRateLimitTracking("count-messages", async () => {
      const response = labelId
        ? await this.client.users.labels.get({ userId: "me", id: labelId })
        : await this.client.users.getProfile({ userId: "me" });
      const count = response.data.messagesTotal;
      if (
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0
      ) {
        throw new Error("Gmail did not return an exact message count");
      }
      return count;
    });
  }

  async getThreads(labelId?: string): Promise<EmailThread[]> {
    return this.withRateLimitTracking("get-threads", async () => {
      const response = await this.client.users.threads.list({
        userId: "me",
        q: labelId ? `in:${labelId}` : undefined,
      });

      const threads = response.data.threads || [];
      const threadPromises = threads.map((thread) =>
        this.getThread(thread.id!),
      );
      return Promise.all(threadPromises);
    });
  }

  async getThread(
    threadId: string,
    options?: GetThreadOptions,
  ): Promise<EmailThread> {
    return this.withRateLimitTracking("get-thread", async () => {
      const data = options?.complete
        ? await getCompleteGmailThread(threadId, this.client, options.signal)
        : (
            await this.client.users.threads.get(
              { userId: "me", id: threadId },
              { signal: options?.signal },
            )
          ).data;

      const messages = (data.messages || [])
        .map((message) => parseMessage(message as MessageWithPayload))
        .filter(
          (message) =>
            options?.includeDrafts ||
            !message.labelIds?.includes(GmailLabel.DRAFT),
        );

      return {
        id: threadId,
        messages,
        snippet: data.snippet || "",
        historyId: data.historyId || undefined,
      };
    });
  }

  async getLabels(options?: {
    includeHidden?: boolean;
  }): Promise<EmailLabel[]> {
    return this.withRateLimitTracking("get-labels", async () => {
      const labels = await this.getRawLabels();
      return labels
        .filter(
          (label) =>
            label.type === "user" &&
            (options?.includeHidden ||
              label.labelListVisibility !== labelVisibility.labelHide),
        )
        .map((label) => ({
          id: label.id!,
          name: label.name!,
          type: label.type!,
          color: label.color || undefined,
          threadsTotal: label.threadsTotal || undefined,
          labelListVisibility: label.labelListVisibility || undefined,
          messageListVisibility: label.messageListVisibility || undefined,
        }));
    });
  }

  async getLabelById(
    labelId: string,
    options?: { throwOnError?: boolean },
  ): Promise<EmailLabel | null> {
    try {
      const label = await getLabelById({
        gmail: this.client,
        id: labelId,
      });
      return {
        id: label.id!,
        name: label.name!,
        type: label.type!,
        color: label.color || undefined,
        threadsTotal: label.threadsTotal || undefined,
        threadsUnread: label.threadsUnread || undefined,
      };
    } catch (error) {
      if (options?.throwOnError && extractErrorInfo(error).status !== 404)
        throw error;
      return null;
    }
  }

  async getLabelsByIds(labelIds: string[]): Promise<Map<string, EmailLabel>> {
    const result = new Map<string, EmailLabel>();
    if (labelIds.length === 0) return result;

    return this.withRateLimitTracking("get-labels-by-ids", async () => {
      const accessToken = getAccessTokenFromClient(this.client);
      const rootUrl = this.client.context._options.rootUrl;
      const batchUrl = rootUrl
        ? `${rootUrl.replace(/\/$/, "")}/batch/gmail/v1`
        : undefined;

      const labels = await getBatchWithRetry<gmail_v1.Schema$Label, EmailLabel>(
        {
          ids: labelIds,
          endpoint: "/gmail/v1/users/me/labels",
          accessToken,
          batchUrl,
          logger: this.logger,
          parse: (label) => ({
            id: label.id!,
            name: label.name!,
            type: label.type!,
            color: label.color || undefined,
            threadsTotal: label.threadsTotal || undefined,
            threadsUnread: label.threadsUnread || undefined,
          }),
        },
      );

      for (const label of labels) {
        if (label.id) result.set(label.id, label);
      }
      return result;
    });
  }

  async getLabelByName(name: string): Promise<EmailLabel | null> {
    const labels = await this.getRawLabels();
    const label = findLabelByName({
      labels,
      name,
      getLabelName: (item) => item.name,
      normalize: normalizeLabelName,
    });
    if (!label) return null;
    return {
      id: label.id!,
      name: label.name!,
      type: label.type!,
      color: label.color || undefined,
      threadsTotal: label.threadsTotal || undefined,
      labelListVisibility: label.labelListVisibility || undefined,
      messageListVisibility: label.messageListVisibility || undefined,
    };
  }

  async getMessage(
    messageId: string,
    options?: {
      includeCalendarContent?: boolean;
      format?: "full" | "metadata";
    },
  ): Promise<ParsedMessage> {
    const message = await getMessage(
      messageId,
      this.client,
      options?.format ?? "full",
    );
    return parseMessage(message, options);
  }

  async getMessageSource(messageId: string): Promise<Buffer> {
    return getRawMessage(messageId, this.client);
  }

  async getMessageSourcePrefix(messageId: string, maxBytes: number) {
    return getRawMessagePrefix(messageId, maxBytes, this.client);
  }

  async getMessageByRfc822MessageId(
    rfc822MessageId: string,
  ): Promise<ParsedMessage | null> {
    const message = await getMessageByRfc822Id(
      rfc822MessageId,
      this.client,
      this.logger,
    );
    if (!message) return null;
    return parseMessage(message);
  }

  async getSentMessages(maxResults = 20): Promise<ParsedMessage[]> {
    return getSentMessages(this.client, this.logger, maxResults);
  }

  async getInboxMessages(maxResults = 20): Promise<ParsedMessage[]> {
    const messages = await queryBatchMessages(this.client, {
      query: "in:inbox",
      maxResults,
      logger: this.logger,
    });
    return messages.messages;
  }

  async getSentMessageIds(options: {
    maxResults: number;
    after?: Date;
    before?: Date;
    pageToken?: string;
  }): Promise<SentMessagePage> {
    const { maxResults, after, before, pageToken } = options;

    const queryParts: string[] = [];
    if (after) {
      queryParts.push(`after:${Math.floor(after.getTime() / 1000) - 1}`);
    }
    if (before) {
      queryParts.push(`before:${Math.floor(before.getTime() / 1000) + 1}`);
    }

    const response = await getMessages(this.client, {
      query: queryParts.join(" ") || undefined,
      maxResults,
      pageToken,
      labelIds: [GmailLabel.SENT],
    });

    return {
      messages: response.messages.map((m) => ({
        id: m.id,
        threadId: m.threadId,
      })),
      nextPageToken: response.nextPageToken,
    };
  }

  async getSentThreadsExcluding(options: {
    excludeToEmails?: string[];
    excludeFromEmails?: string[];
    maxResults?: number;
  }): Promise<EmailThread[]> {
    const {
      excludeToEmails = [],
      excludeFromEmails = [],
      maxResults = 100,
    } = options;

    // Build Gmail query string
    const excludeFilters = [
      ...excludeToEmails.map((email) => `-to:${email}`),
      ...excludeFromEmails.map((email) => `-from:${email}`),
    ];

    const query = `in:sent ${excludeFilters.join(" ")}`.trim();

    // Use the existing Gmail thread functionality - this returns minimal threads
    const response = await getThreadsWithNextPageToken({
      gmail: this.client,
      q: query,
      labelIds: [GmailLabel.SENT],
      maxResults,
      logger: this.logger,
    });

    // Convert minimal threads to EmailThread format (just with id and snippet, no messages)
    return response.threads.map((thread) => ({
      id: thread.id || "",
      snippet: thread.snippet || "",
      messages: [], // Empty - consumer will call getThreadMessages(id) if needed
      historyId: thread.historyId || undefined,
    }));
  }

  async archiveThread(threadId: string, ownerEmail: string): Promise<void> {
    await archiveThread({
      gmail: this.client,
      threadId,
      ownerEmail,
      actionSource: "automation",
    });
  }

  async archiveThreadWithLabel(
    threadId: string,
    ownerEmail: string,
    labelId?: string,
  ): Promise<void> {
    await archiveThread({
      gmail: this.client,
      threadId,
      ownerEmail,
      actionSource: "user",
      labelId,
    });
  }

  async unarchiveThread(threadId: string): Promise<void> {
    await unarchiveThread({ gmail: this.client, threadId });
  }

  async returnSentConversationToInbox(threadId: string) {
    return returnSentConversationToInbox({ gmail: this.client, threadId });
  }

  async getMessageTimesFromSender(options: {
    senderEmail: string;
    maxResults: number;
    after?: Date;
  }) {
    return getGmailMessageTimesFromSender(this.client, options);
  }

  async untrashThread(threadId: string): Promise<void> {
    await untrashThread({ gmail: this.client, threadId });
  }

  async bulkArchiveThreads(
    threads: BulkArchiveThread[],
    ownerEmail: string,
  ): Promise<BulkArchiveResult> {
    const threadIdsByMessageId = new Map<string, Set<string>>();
    const failedThreadIds = new Set<string>();

    for (const thread of threads) {
      if (thread.messageIds.length === 0) {
        failedThreadIds.add(thread.threadId);
      }
      for (const messageId of thread.messageIds) {
        const threadIds = threadIdsByMessageId.get(messageId) ?? new Set();
        threadIds.add(thread.threadId);
        threadIdsByMessageId.set(messageId, threadIds);
      }
    }

    const messageIdChunks = chunk([...threadIdsByMessageId.keys()], 1000);
    for (let index = 0; index < messageIdChunks.length; index++) {
      const messageIds = messageIdChunks[index];

      try {
        await this.withRateLimitTracking("bulk-archive-threads", () =>
          withGmailRetry(() =>
            this.client.users.messages.batchModify({
              userId: "me",
              requestBody: {
                ids: messageIds,
                removeLabelIds: [GmailLabel.INBOX],
              },
            }),
          ),
        );
      } catch (error) {
        for (const messageId of messageIds) {
          for (const threadId of threadIdsByMessageId.get(messageId) ?? []) {
            failedThreadIds.add(threadId);
          }
        }

        if (isRetryableError(extractErrorInfo(error)).isRateLimit) {
          for (const remainingMessageIds of messageIdChunks.slice(index + 1)) {
            for (const messageId of remainingMessageIds) {
              for (const threadId of threadIdsByMessageId.get(messageId) ??
                []) {
                failedThreadIds.add(threadId);
              }
            }
          }
          break;
        }
      }
    }

    const succeededThreadIds = threads
      .map((thread) => thread.threadId)
      .filter((threadId) => !failedThreadIds.has(threadId));

    if (succeededThreadIds.length > 0) {
      await publishBulkActionToTinybird({
        threadIds: succeededThreadIds,
        action: "archive",
        ownerEmail,
      });
    }

    return {
      succeededThreadIds,
      failedThreadIds: threads
        .map((thread) => thread.threadId)
        .filter((threadId) => failedThreadIds.has(threadId)),
    };
  }

  async archiveMessage(messageId: string): Promise<void> {
    const log = this.logger.with({
      action: "archiveMessage",
      messageId,
    });

    try {
      await this.client.users.messages.modify({
        userId: "me",
        id: messageId,
        requestBody: {
          removeLabelIds: [GmailLabel.INBOX],
        },
      });

      log.info("Message archived successfully");
    } catch (error) {
      log.error("Failed to archive message", {
        error,
      });
      throw error;
    }
  }

  async archiveMessages(messageIds: string[], labelId?: string): Promise<void> {
    for (const messageIdsChunk of chunk([...new Set(messageIds)], 1000)) {
      if (messageIdsChunk.length)
        await this.archiveMessagesBulk(messageIdsChunk, labelId);
    }
  }

  async unarchiveMessages(messageIds: string[]): Promise<void> {
    for (const ids of chunk([...new Set(messageIds)], 1000)) {
      if (!ids.length) continue;
      await this.client.users.messages.batchModify({
        userId: "me",
        requestBody: { ids, addLabelIds: [GmailLabel.INBOX] },
      });
    }
  }

  async listInboxMessageRefs(
    options: InboxMessageRefsQuery & {
      pageToken?: string;
      maxResults?: number;
    },
  ): Promise<InboxMessageRefsPage> {
    const { pageToken, maxResults, ...query } = options;
    const page = await this.withRateLimitTracking(
      "list-inbox-message-refs",
      () =>
        getMessages(this.client, {
          query: gmailInboxRefsQuery(query),
          maxResults: Math.min(
            maxResults ?? MAX_MESSAGE_REFS_PAGE_SIZE,
            MAX_MESSAGE_REFS_PAGE_SIZE,
          ),
          pageToken,
        }),
    );
    return {
      messages: page.messages.filter((message) => message.id),
      nextPageToken: page.nextPageToken,
    };
  }

  async setMessagesImportance(
    messageIds: string[],
    important: boolean,
  ): Promise<void> {
    for (const ids of chunk([...new Set(messageIds)], 1000)) {
      if (!ids.length) continue;
      await this.withRateLimitTracking("set-messages-importance", () =>
        withGmailRetry(() =>
          this.client.users.messages.batchModify({
            userId: "me",
            requestBody: important
              ? { ids, addLabelIds: [GmailLabel.IMPORTANT] }
              : { ids, removeLabelIds: [GmailLabel.IMPORTANT] },
          }),
        ),
      );
    }
  }

  // Gmail's "Always mark as important" and "Never mark as important" filters.
  // An earlier importance rule for the same sender is replaced, so the two
  // never fight. A filter that also does other things keeps them, and a
  // narrower filter (more conditions than the sender) is left alone.
  async setSenderImportance({
    from,
    important,
  }: {
    from: string;
    important: boolean;
  }): Promise<void> {
    const sender = from.trim().toLowerCase();
    const response = await getFiltersList({ gmail: this.client });
    const plan = planSenderImportanceFilters(
      response.data.filter ?? [],
      sender,
    );
    for (const { oldId, filter } of plan.recreate) {
      // Created first, so a failure never loses the user's filter. One the
      // same as another filter already exists, so the old one can go.
      try {
        await withGmailRetry(() =>
          this.client.users.settings.filters.create({
            userId: "me",
            requestBody: filter,
          }),
        );
      } catch (error) {
        if (!extractErrorInfo(error).errorMessage.includes("already exists"))
          throw error;
      }
      await this.deleteFilter(oldId);
    }
    for (const id of plan.deleteIds) await this.deleteFilter(id);
    await this.createFilter({
      from: sender,
      ...(important
        ? { addLabelIds: [GmailLabel.IMPORTANT] }
        : { removeLabelIds: [GmailLabel.IMPORTANT] }),
    });
  }

  async trashMessages(messageIds: string[]): Promise<void> {
    await mapWithConcurrency(
      [...new Set(messageIds)],
      GMAIL_MESSAGE_WRITE_CONCURRENCY,
      async (messageId) => {
        try {
          await trashMessage({ gmail: this.client, messageId });
        } catch (error) {
          if (extractErrorInfo(error).status !== 404) throw error;
        }
      },
    );
  }

  async untrashMessages(messageIds: string[]): Promise<void> {
    await mapWithConcurrency(
      [...new Set(messageIds)],
      GMAIL_MESSAGE_WRITE_CONCURRENCY,
      async (messageId) => {
        try {
          await this.client.users.messages.untrash({
            userId: "me",
            id: messageId,
          });
        } catch (error) {
          if (extractErrorInfo(error).status !== 404) throw error;
        }
      },
    );
  }

  async markMessagesStarredState(
    messageIds: string[],
    starred: boolean,
  ): Promise<void> {
    for (const ids of chunk([...new Set(messageIds)], 1000)) {
      await this.client.users.messages.batchModify({
        userId: "me",
        requestBody: starred
          ? { ids, addLabelIds: [GmailLabel.STARRED] }
          : { ids, removeLabelIds: [GmailLabel.STARRED] },
      });
    }
  }

  async markMessagesReadState(
    messageIds: string[],
    read: boolean,
  ): Promise<void> {
    for (const ids of chunk([...new Set(messageIds)], 1000)) {
      if (!ids.length) continue;
      await this.client.users.messages.batchModify({
        userId: "me",
        requestBody: read
          ? { ids, removeLabelIds: [GmailLabel.UNREAD] }
          : { ids, addLabelIds: [GmailLabel.UNREAD] },
      });
    }
  }

  private async archiveMessagesBulk(
    messageIds: string[],
    labelId?: string,
  ): Promise<void> {
    const log = this.logger.with({
      action: "archiveMessagesBulk",
      messageIds: messageIds,
    });

    try {
      await this.client.users.messages.batchModify({
        userId: "me",
        requestBody: {
          ids: messageIds,
          ...(labelId ? { addLabelIds: [labelId] } : {}),
          removeLabelIds: [GmailLabel.INBOX],
        },
      });
    } catch (error) {
      log.error("Failed to archive messages bulk", { error });
      throw error;
    }
  }

  // We don't have permissions for Gmail bulkDelete, so we have to do it one thread at a time
  private async archiveMessagesFromSenders(
    senders: string[],
    ownerEmail: string,
    emailAccountId: string,
    options?: { continueOnError?: boolean },
  ): Promise<number> {
    const log = this.logger.with({
      action: "archiveMessagesFromSenders",
      emailAccountId,
      email: ownerEmail,
      sendersCount: senders.length,
    });
    const continueOnError = options?.continueOnError ?? true;

    if (senders.length === 0) return 0;

    let archivedMessagesCount = 0;

    for (const sender of senders) {
      if (!sender) continue;

      // Archiving removes messages from the `in:inbox` result set, so
      // archiving while paging shifts later pages and skips messages.
      // Finish listing first, then archive.
      const messages: { id: string; threadId: string }[] = [];
      let nextPageToken: string | undefined;
      try {
        do {
          const page = await getMessages(this.client, {
            query: `from:${sender} in:inbox`,
            maxResults: SENDER_ARCHIVE_PAGE_SIZE,
            pageToken: nextPageToken,
          });
          messages.push(...page.messages);
          nextPageToken = page.nextPageToken;
        } while (nextPageToken);
      } catch (error) {
        log.error("Failed to list messages from sender", { sender, error });
        if (!continueOnError) throw error;
        // archive whatever was listed before the failure
      }

      const publishedThreadIds = new Set<string>();

      for (const batch of chunk(messages, SENDER_ARCHIVE_PAGE_SIZE)) {
        try {
          const batchMessageIds = batch.map((msg) => msg.id);
          await this.archiveMessagesBulk(batchMessageIds);
          archivedMessagesCount += batchMessageIds.length;

          const newThreadIds = Array.from(
            new Set(batch.map((msg) => msg.threadId)),
          ).filter((threadId) => !publishedThreadIds.has(threadId));

          const promises = [
            updateEmailMessagesForSender({
              sender,
              messageIds: batchMessageIds,
              emailAccountId,
              action: "archive",
            }),
          ];

          if (newThreadIds.length > 0) {
            promises.push(
              publishBulkActionToTinybird({
                threadIds: newThreadIds,
                action: "archive",
                ownerEmail,
              }),
            );
          }

          await Promise.all(promises);

          newThreadIds.forEach((threadId) => publishedThreadIds.add(threadId));
        } catch (error) {
          log.error("Failed to archive messages from sender", {
            sender,
            error,
          });
          if (!continueOnError) throw error;
        }
      }
    }

    log.info("Completed bulk archive from senders");
    return archivedMessagesCount;
  }

  private async trashThreadsFromSenders(
    senders: string[],
    ownerEmail: string,
    emailAccountId: string,
  ): Promise<void> {
    const log = this.logger.with({
      action: "bulkTrashFromSenders",
      emailAccountId,
      email: ownerEmail,
      sendersCount: senders.length,
    });

    if (senders.length === 0) {
      return;
    }

    for (const sender of senders) {
      if (!sender) {
        continue;
      }

      const allThreadIds = new Set<string>();
      const threadToMessages = new Map<string, string[]>();
      let nextPageToken: string | undefined;

      do {
        try {
          const { messages, nextPageToken: token } = await getMessages(
            this.client,
            {
              query: `from:${sender}`,
              maxResults: 500,
              pageToken: nextPageToken,
            },
          );

          messages.forEach((msg) => {
            allThreadIds.add(msg.threadId);
            const existingMessages = threadToMessages.get(msg.threadId) || [];
            existingMessages.push(msg.id);
            threadToMessages.set(msg.threadId, existingMessages);
          });

          nextPageToken = token;
        } catch (error) {
          log.error("Failed to get messages from sender", {
            sender,
            error,
          });
          // continue processing remaining senders
          nextPageToken = undefined;
        }
      } while (nextPageToken);

      // Trash threads one by one (no bulk delete permission in Gmail)
      if (allThreadIds.size > 0) {
        const successfullyTrashedThreadIds = new Set<string>();

        for (const threadId of allThreadIds) {
          try {
            await this.trashThread(threadId, ownerEmail, "automation");
            successfullyTrashedThreadIds.add(threadId);
          } catch (error) {
            log.error("Failed to trash thread for sender", {
              sender,
              threadId,
              error,
            });
            // Continue processing remaining threads
          }
        }

        if (successfullyTrashedThreadIds.size > 0) {
          try {
            const successfulMessageIds: string[] = [];
            for (const threadId of successfullyTrashedThreadIds) {
              const messages = threadToMessages.get(threadId) || [];
              successfulMessageIds.push(...messages);
            }

            const promises = [
              publishBulkActionToTinybird({
                threadIds: Array.from(successfullyTrashedThreadIds),
                action: "trash",
                ownerEmail,
              }),
            ];

            if (successfulMessageIds.length > 0) {
              promises.push(
                updateEmailMessagesForSender({
                  sender,
                  messageIds: successfulMessageIds,
                  emailAccountId,
                  action: "trash",
                }),
              );
            }

            await Promise.all(promises);
          } catch (error) {
            log.error("Failed to track trash operation for sender", {
              sender,
              error,
            });
          }
        }
      }
    }

    log.info("Completed bulk trash from senders");
  }

  async bulkArchiveFromSenders(
    fromEmails: string[],
    ownerEmail: string,
    emailAccountId: string,
  ): Promise<number> {
    return this.archiveMessagesFromSenders(
      fromEmails,
      ownerEmail,
      emailAccountId,
    );
  }

  async bulkArchiveSenderOrThrow(
    fromEmail: string,
    ownerEmail: string,
    emailAccountId: string,
  ): Promise<number> {
    return this.withRateLimitTracking(
      "bulk-archive-sender",
      async () =>
        await this.archiveMessagesFromSenders(
          [fromEmail],
          ownerEmail,
          emailAccountId,
          { continueOnError: false },
        ),
    );
  }

  async bulkTrashFromSenders(
    fromEmails: string[],
    ownerEmail: string,
    emailAccountId: string,
  ): Promise<void> {
    await this.trashThreadsFromSenders(fromEmails, ownerEmail, emailAccountId);
  }

  async trashThread(
    threadId: string,
    ownerEmail: string,
    actionSource: "user" | "automation",
  ) {
    await trashThread({
      gmail: this.client,
      threadId,
      ownerEmail,
      actionSource,
    });
  }

  async labelMessage({
    messageId,
    labelId,
    labelName,
  }: {
    messageId: string;
    labelId: string;
    labelName: string | null;
  }): Promise<{ usedFallback?: boolean; actualLabelId?: string }> {
    const log = this.logger.with({
      action: "labelMessage",
      messageId,
      labelId,
      labelName,
    });

    try {
      await labelMessage({
        gmail: this.client,
        messageId,
        addLabelIds: [labelId],
      });

      return {};
    } catch (error) {
      const { errorMessage } = extractErrorInfo(error);

      const isLabelNotFound =
        errorMessage.includes("Requested entity was not found") ||
        errorMessage.includes("labelId not found");

      log.info("Label operation failed, checking fallback", {
        errorMessage,
        isLabelNotFound,
        hasLabelName: Boolean(labelName),
      });

      if (isLabelNotFound && labelName) {
        log.warn("Label not found by ID, trying to get or create by name");

        const label = await getOrCreateLabel({
          gmail: this.client,
          name: labelName,
        });
        await labelMessage({
          gmail: this.client,
          messageId,
          addLabelIds: [label.id!],
        });

        return {
          usedFallback: true,
          actualLabelId: label.id!,
        };
      }

      // Handle case where label was deleted but we don't have the name to recreate it
      if (isLabelNotFound && !labelName) {
        log.warn(
          "Label was deleted but labelName is not available for recreation. Skipping label action.",
        );
        return {};
      }

      // Re-throw if not a "not found" error
      throw error;
    }
  }

  async starMessage(messageId: string): Promise<void> {
    await labelMessage({
      gmail: this.client,
      messageId,
      addLabelIds: [GmailLabel.STARRED],
    });
  }

  async getDraft(draftId: string) {
    return getDraft(draftId, this.client);
  }

  async getDraftReferenceForMessage(messageId: string) {
    const draftId = await getDraftIdForMessage(this.client, messageId);
    return draftId ? { id: draftId } : null;
  }

  async deleteDraft(draftId: string, version?: string): Promise<boolean> {
    return deleteDraft(this.client, draftId, version);
  }

  async sendDraft(
    draftId: string,
  ): Promise<{ messageId: string; threadId: string }> {
    return sendDraft(this.client, draftId);
  }

  async createDraft(params: {
    to: string;
    from?: string;
    cc?: string;
    bcc?: string;
    subject: string;
    messageHtml: string;
    replyToMessageId?: string;
    forwardedMessageId?: string;
  }): Promise<{ id: string }> {
    this.logger.info("Creating Gmail draft", {
      replyToMessageId: params.replyToMessageId,
      forwardedMessageId: params.forwardedMessageId,
    });

    let threadId: string | undefined;
    let headerMessageId = "";
    let parentReferences: string | undefined;

    if (params.replyToMessageId) {
      try {
        const originalMessage = await this.getMessage(params.replyToMessageId);
        threadId = originalMessage.threadId;
        headerMessageId = originalMessage.headers?.["message-id"] || "";
        parentReferences = originalMessage.headers?.references;
      } catch {
        this.logger.warn("Could not get original message for threading");
      }
    }

    // A forward draft holds the forwarded files itself, the same way a sent
    // forward would, so sending the draft carries them.
    let forwardedAttachments: MailAttachment[] = [];
    if (params.forwardedMessageId) {
      const forwarded = await getForwardedMessage(
        this.client,
        params.forwardedMessageId,
      );
      threadId = forwarded.threadId;
      forwardedAttachments = forwarded.attachments;
    }

    const message = await buildMailMessage({
      from: params.from,
      to: params.to,
      cc: params.cc,
      bcc: params.bcc,
      subject: params.subject,
      text: convertEmailHtmlToText({ htmlText: params.messageHtml }),
      html: params.messageHtml,
      attachments: forwardedAttachments,
      ...buildThreadingHeaders({
        headerMessageId,
        references: parentReferences,
      }),
      headers: { "X-Mailer": "Inbox Zero Web" },
    });

    const result = await uploadGmailDraftMessage(
      this.client,
      { threadId },
      message,
    );

    this.logger.info("Gmail draft created", { draftId: result.id });
    return { id: result.id || "" };
  }

  async updateDraft(
    draftId: string,
    params: {
      messageHtml?: string;
      subject?: string;
      to?: string;
      from?: string;
      cc?: string;
      bcc?: string;
    },
  ): Promise<void> {
    this.logger.info("Updating Gmail draft", { draftId });
    await rewriteGmailDraft({ gmail: this.client, draftId, text: params });
    this.logger.info("Gmail draft updated", { draftId });
  }

  async getDraftAttachments(draftId: string) {
    return getGmailDraftAttachments(this.client, draftId);
  }

  async addDraftAttachment(
    draftId: string,
    attachment: DraftAttachmentMetadata & { content: Buffer },
  ) {
    await rewriteGmailDraft({
      gmail: this.client,
      draftId,
      addAttachment: attachment,
    });
    const result = await getRequiredGmailDraftAttachments(this.client, draftId);
    return { ...result, attachmentId: attachment.id };
  }

  async removeDraftAttachment(draftId: string, attachmentId: string) {
    await rewriteGmailDraft({
      gmail: this.client,
      draftId,
      removeAttachmentId: attachmentId,
    });
    return getRequiredGmailDraftAttachments(this.client, draftId);
  }

  async startDraftAttachmentUpload(
    draftId: string,
    attachment: DraftAttachmentMetadata,
  ): Promise<DraftAttachmentUploadStart> {
    const template = await buildGmailDraftUploadTemplate({
      gmail: this.client,
      draftId,
      attachment,
    });
    const sessionUri = await startGmailDraftUploadSession({
      accessToken: this.getAccessToken(),
      draftId,
      threadId: template.threadId,
      totalBytes: template.totalBytes,
    });
    return {
      type: "gmail-message",
      sessionUri,
      parts: template.parts,
      totalBytes: template.totalBytes,
    };
  }

  async draftEmail(
    email: ParsedMessage,
    args: {
      to?: string;
      subject?: string;
      content: string;
      cc?: string;
      bcc?: string;
      attachments?: MailAttachment[];
    },
    userEmail: string,
    executedRule?: { id: string; threadId: string; emailAccountId: string },
  ): Promise<{ draftId: string }> {
    if (shouldSkipAutoDraft({ logger: this.logger, source: "google" })) {
      return { draftId: "" };
    }

    this.logger.info("Creating Gmail draft", {
      hasExecutedRule: Boolean(executedRule),
      contentLength: args.content?.length,
    });

    const [userEmails, from] = await Promise.all([
      this.getSelfEmailAddresses(userEmail),
      this.getReplyFromAddress(email),
    ]);
    const draftPromise = draftEmail(
      this.client,
      email,
      { ...args, from },
      userEmails,
    );
    let result: Awaited<typeof draftPromise>;

    if (executedRule) {
      [result] = await Promise.all([
        draftPromise,
        handlePreviousDraftDeletion({
          client: this,
          executedRule,
          logger: this.logger,
        }),
      ]);
    } else {
      result = await draftPromise;
    }

    const draftId = result.data.id || "";
    this.logger.info("Gmail draft created successfully", {
      draftId,
      gmailMessageId: result.data.message?.id,
    });

    return { draftId };
  }

  async replyToEmail(
    email: ParsedMessage,
    content: string,
    options?: {
      replyTo?: string;
      from?: string;
      cc?: string;
      bcc?: string;
      attachments?: MailAttachment[];
    },
  ): Promise<{ messageId: string }> {
    const result = await replyToEmail(
      this.client,
      email,
      content,
      options?.from ?? (await this.getReplyFromAddress(email)),
      options,
    );
    return { messageId: requireSentMessageId(result.data.id) };
  }

  async sendEmail(args: {
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    messageText: string;
    attachments?: MailAttachment[];
  }): Promise<{ messageId: string }> {
    const result = await sendEmailWithPlainText(this.client, args);
    return { messageId: requireSentMessageId(result.data.id) };
  }

  async sendEmailWithHtml(body: SendEmailBody) {
    const result = await sendEmailWithHtml(
      this.client,
      {
        ...body,
        attachments: toMailerAttachments(body.attachments),
      },
      this.logger,
    );
    return {
      messageId: result.data.id || "",
      threadId: result.data.threadId || "",
    };
  }

  async forwardEmail(
    email: ParsedMessage,
    args: {
      to: string;
      cc?: string;
      bcc?: string;
      content?: string;
      from?: string;
    },
  ): Promise<{ messageId: string }> {
    const parsedMessage = await this.getMessage(email.id);

    const result = await forwardEmail(this.client, parsedMessage, args);
    return { messageId: requireSentMessageId(result.data.id) };
  }

  async markSpam(threadId: string): Promise<void> {
    await markSpam({ gmail: this.client, threadId });
  }

  async markNotSpam(threadId: string): Promise<void> {
    await markNotSpam({ gmail: this.client, threadId });
  }

  async markRead(threadId: string): Promise<void> {
    await markReadThread({
      gmail: this.client,
      threadId,
      read: true,
    });
  }

  async blockUnsubscribedEmail(messageId: string): Promise<void> {
    const log = this.logger.with({
      action: "blockUnsubscribedEmail",
      messageId,
    });

    const unsubscribeLabel =
      await this.getOrCreateInboxZeroLabel("unsubscribed");

    if (unsubscribeLabel?.id) {
      log.warn("Unsubscribe label not found");
    }

    await labelMessage({
      gmail: this.client,
      messageId,
      addLabelIds: unsubscribeLabel?.id ? [unsubscribeLabel.id] : undefined,
      removeLabelIds: [GmailLabel.INBOX],
    });
  }

  async getThreadMessages(threadId: string): Promise<ParsedMessage[]> {
    return getThreadMessages(threadId, this.client);
  }

  async getThreadMessagesInInbox(threadId: string): Promise<ParsedMessage[]> {
    const messages = await getThreadMessages(threadId, this.client);
    return messages.filter((message) =>
      message.labelIds?.includes(GmailLabel.INBOX),
    );
  }

  async removeThreadLabel(threadId: string, labelId: string): Promise<void> {
    await removeThreadLabel(this.client, threadId, labelId);
  }

  async removeThreadLabels(
    threadId: string,
    labelIds: string[],
  ): Promise<void> {
    if (!labelIds.length) return;

    await labelThread({
      gmail: this.client,
      threadId,
      removeLabelIds: labelIds,
    });
  }

  async createLabel(name: string): Promise<EmailLabel> {
    const label = await createLabel({
      gmail: this.client,
      name,
      messageListVisibility: messageVisibility.show,
      labelListVisibility: labelVisibility.labelShow,
    });
    await this.invalidateLabelsCache();

    return {
      id: label.id!,
      name: label.name!,
      type: label.type!,
    };
  }

  async deleteLabel(labelId: string): Promise<void> {
    try {
      await withGmailRetry(() =>
        this.client.users.labels.delete({
          userId: "me",
          id: labelId,
        }),
      );
    } catch (error) {
      if (extractErrorInfo(error).status !== 404) throw error;
      this.logger.info("Label was already deleted", { labelId });
    }
    await this.invalidateLabelsCache();
  }

  getDefaultLabelColor(colorName: LabelColorName): EmailLabelColor {
    return getGmailDefaultLabelColor(colorName);
  }

  async updateLabel(labelId: string, update: EmailLabelUpdate): Promise<void> {
    await this.client.users.labels.patch({
      userId: "me",
      id: labelId,
      requestBody: update,
    });
    await this.invalidateLabelsCache();
  }

  async getOrCreateInboxZeroLabel(key: InboxZeroLabel): Promise<EmailLabel> {
    const label = await getOrCreateInboxZeroLabel({
      gmail: this.client,
      key,
    });
    await this.invalidateLabelsCache();
    return {
      id: label.id!,
      name: label.name!,
      type: label.type!,
      threadsTotal: label.threadsTotal || undefined,
    };
  }

  async getOriginalMessage(
    originalMessageId: string | undefined,
  ): Promise<ParsedMessage | null> {
    if (!originalMessageId) return null;
    const originalMessage = await getMessageByRfc822Id(
      originalMessageId,
      this.client,
      this.logger,
    );
    if (!originalMessage) return null;
    return parseMessage(originalMessage);
  }

  async getFiltersList(): Promise<EmailFilter[]> {
    const response = await getFiltersList({ gmail: this.client });
    return (response.data.filter || []).map((filter) => ({
      id: filter.id || "",
      criteria: {
        from: filter.criteria?.from || undefined,
      },
      action: {
        addLabelIds: filter.action?.addLabelIds || undefined,
        removeLabelIds: filter.action?.removeLabelIds || undefined,
      },
    }));
  }

  async createFilter(options: {
    from: string;
    addLabelIds?: string[];
    removeLabelIds?: string[];
  }) {
    return createFilter({
      gmail: this.client,
      ...options,
      logger: this.logger,
    });
  }

  async createAutoArchiveFilter(options: {
    from: string;
    gmailLabelId?: string;
  }) {
    return createAutoArchiveFilter({
      gmail: this.client,
      from: options.from,
      gmailLabelId: options.gmailLabelId,
      logger: this.logger,
    });
  }

  async createBlockFilter(options: { from: string }) {
    return createBlockFilter({
      gmail: this.client,
      from: options.from,
      logger: this.logger,
    });
  }

  async deleteFilter(id: string) {
    return deleteFilter({ gmail: this.client, id });
  }

  async hasFilter(id: string) {
    return hasFilter({ gmail: this.client, id });
  }

  async getMessagesWithPagination(options: {
    query?: string;
    maxResults?: number;
    pageToken?: string;
    folderId?: string;
    before?: Date;
    after?: Date;
    inboxOnly?: boolean;
    unreadOnly?: boolean;
    includeDrafts?: boolean;
  }): Promise<{
    messages: ParsedMessage[];
    nextPageToken?: string;
  }> {
    // Build query string for date filtering
    let query = options.query || "";

    if (options.inboxOnly && !query.includes("in:")) {
      query += " in:inbox";
    }

    if (options.unreadOnly && !query.includes("is:unread")) {
      query += " is:unread";
    }

    if (options.before) {
      query += ` before:${Math.floor(options.before.getTime() / 1000) + 1}`;
    }

    if (options.after) {
      query += ` after:${Math.floor(options.after.getTime() / 1000) - 1}`;
    }

    if (!options.includeDrafts) {
      query += ` -label:${GmailLabel.DRAFT}`;
    }

    const response = await getMessages(this.client, {
      query: query.trim() || undefined,
      maxResults: options.maxResults || 20,
      pageToken: options.pageToken || undefined,
    });

    const messageIds = (response.messages || [])
      .map((message) => message.id)
      .filter((id): id is string => Boolean(id));
    const parsedMessages = await this.fetchParsedMessages(messageIds);

    return {
      messages: parsedMessages,
      nextPageToken: response.nextPageToken || undefined,
    };
  }

  async searchMessages(options: {
    query: string;
    mailboxSearch?: ProviderMailboxSearch;
    maxResults?: number;
    pageToken?: string;
    labelIds?: string[];
    includeSpamTrash?: boolean;
    folder?: "spam" | "trash";
  }): Promise<{ messages: ParsedMessage[]; nextPageToken?: string }> {
    const query = options.mailboxSearch
      ? gmailMailboxQuery(options.mailboxSearch)
      : options.query;
    const folder =
      options.mailboxSearch?.mailbox === "spam" ||
      options.mailboxSearch?.mailbox === "trash"
        ? options.mailboxSearch.mailbox
        : options.folder;
    const labelIds =
      options.labelIds ??
      (folder === "spam"
        ? [GmailLabel.SPAM]
        : folder === "trash"
          ? [GmailLabel.TRASH]
          : undefined);
    const response = await getMessages(this.client, {
      query,
      maxResults: options.maxResults || 20,
      pageToken: options.pageToken || undefined,
      labelIds,
      includeSpamTrash:
        options.includeSpamTrash ||
        queryIncludesSpamOrTrash(query) ||
        labelIds?.some(
          (labelId) =>
            labelId === GmailLabel.SPAM || labelId === GmailLabel.TRASH,
        ),
    });

    const messageIds = (response.messages || [])
      .map((message) => message.id)
      .filter((id): id is string => Boolean(id));
    const parsedMessages = await this.fetchParsedMessages(messageIds);

    return {
      messages: parsedMessages,
      nextPageToken: response.nextPageToken || undefined,
    };
  }

  async getMessagesWithAttachments(options: {
    maxResults?: number;
    pageToken?: string;
  }): Promise<{ messages: ParsedMessage[]; nextPageToken?: string }> {
    return this.getMessagesWithPagination({
      query: "has:attachment",
      maxResults: options.maxResults,
      pageToken: options.pageToken,
    });
  }

  async getMessagesFromSender(options: {
    senderEmail: string;
    maxResults?: number;
    pageToken?: string;
    before?: Date;
    after?: Date;
  }): Promise<{
    messages: ParsedMessage[];
    nextPageToken?: string;
  }> {
    return this.getMessagesWithPagination({
      query: `from:${options.senderEmail}`,
      maxResults: options.maxResults,
      pageToken: options.pageToken,
      before: options.before,
      after: options.after,
    });
  }

  async getThreadsWithParticipant(options: {
    participantEmail: string;
    maxThreads?: number;
  }): Promise<EmailThread[]> {
    const { participantEmail, maxThreads = 5 } = options;

    const query = `from:${participantEmail} OR to:${participantEmail}`;
    const { threads: gmailThreads } = await getThreadsWithNextPageToken({
      gmail: this.client,
      q: query,
      maxResults: maxThreads,
      logger: this.logger,
    });

    const threadIds = gmailThreads
      .map((t) => t.id)
      .filter((id): id is string => !!id);

    if (threadIds.length === 0) {
      return [];
    }

    const threads = await getThreadsBatch(
      threadIds,
      getAccessTokenFromClient(this.client),
      this.logger,
    );

    return threads
      .filter((thread) => !!thread.id)
      .map((thread) => ({
        id: thread.id!,
        messages:
          thread.messages?.map((message) =>
            parseMessage(message as MessageWithPayload),
          ) || [],
        snippet: decodeSnippet(thread.snippet),
      }));
  }

  async getThreadsWithLabel(options: {
    labelId: string;
    maxResults?: number;
  }): Promise<EmailThread[]> {
    const { threads } = await this.getThreadsWithQuery({
      query: { labelId: options.labelId },
      maxResults: options.maxResults,
    });
    return threads;
  }

  async getLatestMessageFromThreadSnapshot(
    threadSnapshot: Pick<EmailThread, "id" | "messages">,
  ): Promise<ParsedMessage | null> {
    const latestMessage = getLatestNonDraftMessage({
      messages: threadSnapshot.messages,
      isDraft: (message) =>
        message.labelIds?.includes(GmailLabel.DRAFT) ?? false,
      getTimestamp: getMessageTimestamp,
    });
    if (latestMessage) return latestMessage;

    return this.getLatestMessageInThread(threadSnapshot.id);
  }

  async getLatestMessageInThread(
    threadId: string,
  ): Promise<ParsedMessage | null> {
    const thread = await this.getThread(threadId);
    return getLatestNonDraftMessage({
      messages: thread.messages,
      isDraft: (message) =>
        message.labelIds?.includes(GmailLabel.DRAFT) ?? false,
      getTimestamp: getMessageTimestamp,
    });
  }

  async getDrafts(options?: { maxResults?: number }): Promise<ParsedMessage[]> {
    const response = await this.client.users.drafts.list({
      userId: "me",
      maxResults: options?.maxResults || 50,
    });

    const drafts = response.data.drafts || [];
    const messagePromises = drafts
      .filter((draft) => draft.message?.id)
      .map((draft) => this.getMessage(draft.message!.id!));

    return Promise.all(messagePromises);
  }

  async getMessagesBatch(messageIds: string[]): Promise<ParsedMessage[]> {
    const rootUrl = this.client.context._options.rootUrl;
    const batchUrl = rootUrl
      ? `${rootUrl.replace(/\/$/, "")}/batch/gmail/v1`
      : undefined;
    return getMessagesBatch({
      messageIds,
      accessToken: getAccessTokenFromClient(this.client),
      batchUrl,
      logger: this.logger,
    });
  }

  private async fetchParsedMessages(
    messageIds: string[],
  ): Promise<ParsedMessage[]> {
    if (messageIds.length === 0) return [];
    if (messageIds.length === 1) {
      return [await this.getMessage(messageIds[0])];
    }

    const GMAIL_BATCH_LIMIT = 100;
    const byId = new Map<string, ParsedMessage>();
    for (let i = 0; i < messageIds.length; i += GMAIL_BATCH_LIMIT) {
      const chunk = messageIds.slice(i, i + GMAIL_BATCH_LIMIT);
      const batch = await this.getMessagesBatch(chunk);
      for (const message of batch) {
        byId.set(message.id, message);
      }
    }

    // Preserve Gmail's original list/search ordering even if retries resolved
    // items out of order. Re-fetch any omitted ID individually so non-retryable
    // per-message errors surface instead of silently dropping a message.
    const ordered: ParsedMessage[] = [];
    for (const id of messageIds) {
      const message = byId.get(id);
      if (message) {
        ordered.push(message);
      } else {
        ordered.push(await this.getMessage(id));
      }
    }
    return ordered;
  }

  async syncLocalMail(
    request: LocalMailSyncRequest,
    context: { emailAccountId: string },
  ): Promise<LocalMailSyncResponse> {
    if (
      !context.emailAccountId ||
      (this.emailAccountId && this.emailAccountId !== context.emailAccountId)
    )
      throw new Error("Local mail account context mismatch");
    const base = {
      emailAccountId: context.emailAccountId,
      gmail: this.client,
      logger: this.logger,
    };
    switch (request.phase) {
      case "capabilities":
        return {
          status: "ok",
          phase: request.phase,
          result: {
            strategy: this.localMailSyncStrategy,
            excludedFolderIds: [],
            maxHydrationMessages: 25,
          },
        };
      case "history-baseline":
        return {
          status: "ok",
          phase: request.phase,
          result: {
            cursor: await captureGmailMailHistoryCursor({
              ...base,
              after: new Date(request.after),
              before:
                request.before === undefined
                  ? undefined
                  : new Date(request.before),
            }),
          },
        };
      case "history-backfill":
        return {
          status: "ok",
          phase: request.phase,
          result: await getGmailMailBackfillPage({
            ...base,
            ...request,
            after: new Date(request.after),
            before: new Date(request.before),
          }),
        };
      case "history-changes": {
        const result = await getGmailMailChangesPage({
          ...base,
          ...request,
          after: new Date(request.after),
          before:
            request.before === undefined ? undefined : new Date(request.before),
        });
        return result.resetRequired
          ? { status: "reset-required", phase: request.phase }
          : { status: "ok", phase: request.phase, result };
      }
      case "history-hydrate":
        return {
          status: "ok",
          phase: request.phase,
          result: await hydrateGmailMailMessages({
            ...base,
            ...request,
            after: new Date(request.after),
            before:
              request.before === undefined
                ? undefined
                : new Date(request.before),
            priority: request.stream === "changes" ? "current" : "backfill",
          }),
        };
      default:
        return { status: "unsupported", strategy: this.localMailSyncStrategy };
    }
  }

  async getMailboxSyncPage(options: {
    after?: Date;
    cursor?: string;
    folderId?: string;
    limit: number;
    includeBodies?: boolean;
  }) {
    return getGmailMailboxSyncPage({
      gmail: this.client,
      accessToken: getAccessTokenFromClient(this.client),
      logger: this.logger,
      ...options,
    });
  }

  getAccessToken(): string {
    return getAccessTokenFromClient(this.client);
  }

  async searchContacts(query: string) {
    // The Google emulator has no People API, so compose would otherwise 404.
    if (isGoogleOauthEmulationEnabled()) return [];
    const client = getContactsClient({ accessToken: this.getAccessToken() });
    return this.withRateLimitTracking("search-contacts", () =>
      searchContacts(client, query, this.logger),
    );
  }

  async getContactPhotos() {
    if (isGoogleOauthEmulationEnabled()) return {};
    const client = getContactsClient({ accessToken: this.getAccessToken() });
    return this.withRateLimitTracking("list-contact-photos", () =>
      listContactPhotos(client, this.logger),
    );
  }

  async markReadThread(threadId: string, read: boolean): Promise<void> {
    await markReadThread({
      gmail: this.client,
      threadId,
      read,
    });
  }

  async checkIfReplySent(senderEmail: string): Promise<boolean> {
    const log = this.logger.with({
      action: "checkIfReplySent",
      sender: senderEmail,
    });

    try {
      const query = `from:me to:${senderEmail} label:sent`;
      const response = await getMessages(this.client, {
        query,
        maxResults: 1,
      });
      const sent = (response.messages?.length ?? 0) > 0;
      log.info("Checked for sent reply", { sent });
      return sent;
    } catch (error) {
      log.error("Error checking if reply was sent", {
        error,
      });
      return true; // Default to true on error (safer for TO_REPLY filtering)
    }
  }

  async countReceivedMessages(
    senderEmail: string,
    threshold: number,
  ): Promise<number> {
    const log = this.logger.with({
      action: "countReceivedMessages",
      sender: senderEmail,
      threshold,
    });

    try {
      const query = `from:${senderEmail}`;
      log.info("Checking received message count");

      // Fetch up to the threshold number of message IDs.
      const response = await getMessages(this.client, {
        query,
        maxResults: threshold,
      });
      const count = response.messages?.length ?? 0;

      log.info("Received message count check result", { count });
      return count;
    } catch (error) {
      log.error("Error counting received messages", { error });
      return 0; // Default to 0 on error
    }
  }

  getAttachmentStream(
    messageId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ) {
    return getGmailAttachmentStream(
      this.client,
      messageId,
      attachmentId,
      signal,
    );
  }

  async getAttachment(
    messageId: string,
    attachmentId: string,
  ): Promise<{ data: string; size: number }> {
    const attachment = await getGmailAttachment(
      this.client,
      messageId,
      attachmentId,
    );
    return {
      data: attachment.data || "",
      size: attachment.size || 0,
    };
  }

  async getThreadsWithQuery(options: {
    query?: ThreadsQuery;
    maxResults?: number;
    pageToken?: string;
    messageFormat?: "full" | "metadata";
    includeBccRecipients?: boolean;
    filterThreadsBeforeHydration?: (
      candidates: Array<{ id: string; historyId?: string }>,
    ) => Promise<Set<string>>;
  }): Promise<{
    threads: EmailThread[];
    nextPageToken?: string;
  }> {
    return this.withRateLimitTracking("get-threads-with-query", async () => {
      const {
        fromEmail,
        toEmail,
        ccEmail,
        subject,
        after,
        before,
        isUnread,
        type,
        excludeLabelNames,
        labelIds,
        labelId,
      } = options.query || {};

      function getQuery() {
        const queryParts: string[] = [];

        if (fromEmail) {
          queryParts.push(`from:${fromEmail}`);
        }

        if (toEmail) {
          // Gmail doesn't match "to:@domain", only the bare domain, which is
          // looser, so domain matches are narrowed again below.
          const recipient = toEmail.trim().replace(/^@/, "");
          queryParts.push(
            `{to:${recipient} cc:${recipient}${options.includeBccRecipients ? ` bcc:${recipient}` : ""}}`,
          );
        }

        if (ccEmail) {
          queryParts.push(`cc:${ccEmail.trim().replace(/^@/, "")}`);
        }

        // A subject is left out of the Gmail query: Gmail's subject: matches
        // whole words only, so "invo" would find nothing that the app's
        // "subject contains" (local engine, Outlook, notifications) matches.
        // The pages read are narrowed to the subject below instead.

        if (after) {
          const afterSeconds = Math.floor(after.getTime() / 1000);
          queryParts.push(`after:${afterSeconds}`);
        }

        if (before) {
          const beforeSeconds = Math.floor(before.getTime() / 1000);
          queryParts.push(`before:${beforeSeconds}`);
        }

        if (isUnread) {
          queryParts.push("is:unread");
        }

        if (type === "archive") {
          queryParts.push(`-in:${GmailLabel.INBOX}`);
        }

        if (excludeLabelNames) {
          for (const labelName of excludeLabelNames) {
            queryParts.push(`-label:"${labelName}"`);
          }
        }

        return queryParts.length > 0 ? queryParts.join(" ") : undefined;
      }

      function getLabelIds(type?: string | null) {
        if (labelIds?.length) {
          return labelIds;
        }
        if (labelId) return [labelId];

        switch (type) {
          case "inbox":
            return [GmailLabel.INBOX];
          case "sent":
            return [GmailLabel.SENT];
          case "draft":
            return [GmailLabel.DRAFT];
          case "trash":
            return [GmailLabel.TRASH];
          case "spam":
            return [GmailLabel.SPAM];
          case "starred":
            return [GmailLabel.STARRED];
          case "important":
            return [GmailLabel.IMPORTANT];
          case "unread":
            return [GmailLabel.UNREAD];
          case "archive":
            return;
          case "all":
            return;
          default:
            if (!type || type === "undefined" || type === "null")
              return [GmailLabel.INBOX];
            return [type];
        }
      }

      const resolvedLabelIds = getLabelIds(type);
      const threads: EmailThread[] = [];
      const maxResults = options.maxResults || 50;
      const domainFilter = fromEmail?.trim().startsWith("@") ? fromEmail : null;
      const recipientDomainFilter = toEmail?.trim().startsWith("@")
        ? toEmail
        : null;
      const ccDomainFilter = ccEmail?.trim().startsWith("@") ? ccEmail : null;
      // The subject is matched only here ("contains", like everywhere else
      // in the app), so its pages are scanned.
      const filtersLocally = Boolean(
        domainFilter || recipientDomainFilter || ccDomainFilter || subject,
      );
      let nextPageToken = options.pageToken;
      for (let page = 0; page < (filtersLocally ? 5 : 1); page++) {
        const result = await getThreadsWithNextPageToken({
          gmail: this.client,
          q: getQuery(),
          labelIds: resolvedLabelIds || [],
          maxResults: maxResults - threads.length,
          pageToken: nextPageToken,
          includeSpamTrash: resolvedLabelIds?.some(
            (labelId) =>
              labelId === GmailLabel.SPAM || labelId === GmailLabel.TRASH,
          ),
          logger: this.logger,
        });
        let threadsToHydrate = result.threads;
        if (options.filterThreadsBeforeHydration && threadsToHydrate.length) {
          const candidates = threadsToHydrate
            .filter((t): t is typeof t & { id: string } => Boolean(t.id))
            .map((t) => ({
              id: t.id,
              historyId: t.historyId ?? undefined,
            }));
          const idsToHydrate =
            await options.filterThreadsBeforeHydration(candidates);
          threadsToHydrate = threadsToHydrate.filter(
            (t) => Boolean(t.id) && idsToHydrate.has(t.id!),
          );
        }
        const hydrated = await this.hydrateThreads(
          threadsToHydrate,
          options.messageFormat,
          resolvedLabelIds?.some(
            (labelId) =>
              labelId === GmailLabel.SPAM || labelId === GmailLabel.TRASH,
          ),
        );
        threads.push(
          ...hydrated.filter(
            (thread) =>
              !filtersLocally ||
              thread.messages.some((message) => {
                if (
                  domainFilter &&
                  !matchesSenderFilter(message.headers.from, domainFilter)
                )
                  return false;
                if (
                  recipientDomainFilter &&
                  !matchesRecipientFilter(
                    message.headers,
                    recipientDomainFilter,
                  ) &&
                  !(
                    options.includeBccRecipients &&
                    matchesRecipientFilter(
                      { to: message.headers.bcc },
                      recipientDomainFilter,
                    )
                  )
                )
                  return false;
                if (
                  ccDomainFilter &&
                  !matchesCcFilter(message.headers, ccDomainFilter)
                )
                  return false;
                if (
                  subject &&
                  !matchesSubjectFilter(message.headers.subject, subject)
                )
                  return false;
                const labels = message.labelIds ?? [];
                if (resolvedLabelIds?.some((label) => !labels.includes(label)))
                  return false;
                if (isUnread && !labels.includes(GmailLabel.UNREAD))
                  return false;
                if (type === "archive" && labels.includes(GmailLabel.INBOX))
                  return false;
                const timestamp = Number(message.internalDate);
                if (after && !(timestamp > after.getTime())) return false;
                if (before && !(timestamp < before.getTime())) return false;
                return true;
              }),
          ),
        );
        nextPageToken = result.nextPageToken || undefined;
        if (!nextPageToken || threads.length >= maxResults) break;
      }
      return { threads, nextPageToken };
    });
  }

  async searchThreads(options: {
    query: string;
    maxResults?: number;
    pageToken?: string;
    messageFormat?: "full" | "metadata";
    includeSpamTrash?: boolean;
    folder?: "spam" | "trash";
    labelIds?: string[];
  }): Promise<{
    threads: EmailThread[];
    nextPageToken?: string;
  }> {
    return this.withRateLimitTracking("search-threads", async () => {
      // The query is passed through verbatim so Gmail operators (from:,
      // subject:, has:attachment, ...) work like the Gmail search box.
      // Spam and trash stay out unless the search is scoped to them.
      const labelIds = searchLabelIds(options);
      const includeSpamTrash = Boolean(
        options.includeSpamTrash ||
          queryIncludesSpamOrTrash(options.query) ||
          labelIds.some(
            (labelId) =>
              labelId === GmailLabel.SPAM || labelId === GmailLabel.TRASH,
          ),
      );
      const { threads: gmailThreads, nextPageToken } =
        await getThreadsWithNextPageToken({
          gmail: this.client,
          q: options.query,
          labelIds,
          maxResults: options.maxResults || 50,
          pageToken: options.pageToken || undefined,
          includeSpamTrash,
          logger: this.logger,
        });

      return {
        threads: await this.hydrateThreads(
          gmailThreads,
          options.messageFormat,
          includeSpamTrash,
        ),
        nextPageToken: nextPageToken || undefined,
      };
    });
  }

  private async hydrateThreads(
    gmailThreads: gmail_v1.Schema$Thread[] | undefined,
    messageFormat?: "full" | "metadata",
    includeSpamTrash?: boolean,
  ): Promise<EmailThread[]> {
    const threadIds =
      gmailThreads?.map((t) => t.id).filter((id): id is string => !!id) || [];
    const threads = await getThreadsBatch(
      threadIds,
      getAccessTokenFromClient(this.client),
      this.logger,
      messageFormat === "metadata" || includeSpamTrash
        ? {
            ...(messageFormat === "metadata"
              ? { format: "metadata" as const }
              : {}),
            ...(includeSpamTrash ? { includeSpamTrash: true } : {}),
          }
        : undefined,
    );

    return threads
      .map((thread) => {
        const id = thread.id;
        if (!id) return null;

        const emailThread: EmailThread = {
          id,
          messages:
            thread.messages?.map((message) =>
              parseMessage(message as MessageWithPayload),
            ) || [],
          snippet: decodeSnippet(thread.snippet),
          historyId: thread.historyId || undefined,
        };
        return emailThread;
      })
      .filter((thread): thread is EmailThread => thread !== null);
  }

  async hasPreviousCommunicationsWithSenderOrDomain(options: {
    from: string;
    date: Date;
    messageId: string;
  }): Promise<boolean> {
    return hasPreviousCommunicationsWithSenderOrDomain(this.client, options);
  }

  async getThreadsFromSenderWithSubject(
    sender: string,
    limit: number,
  ): Promise<Array<{ id: string; snippet: string; subject: string }>> {
    return getThreadsFromSenderWithSubject(
      this.client,
      this.getAccessToken(),
      sender,
      limit,
      this.logger,
    );
  }

  async watchEmails(): Promise<{
    expirationDate: Date;
    subscriptionId?: string;
  } | null> {
    const res = await watchGmail(this.client, this.logger);

    if (res.expiration) {
      const expirationDate = new Date(+res.expiration);
      return { expirationDate };
    }
    return null;
  }

  async unwatchEmails(): Promise<void> {
    await unwatchGmail(this.client);
  }

  // Gmail: The first message id in a thread is the threadId
  isReplyInThread(message: ParsedMessage): boolean {
    return !!(message.id && message.id !== message.threadId);
  }

  isSentMessage(message: ParsedMessage): boolean {
    return message.labelIds?.includes(GmailLabel.SENT) || false;
  }

  async getFolders() {
    this.logger.warn("Getting folders is not supported for Gmail");
    return [];
  }

  async getFolderCounts() {
    return [];
  }

  async getForwardingAddresses(): Promise<string[]> {
    const addresses = await getForwardingAddresses(this.client);
    return addresses
      .map((address) => address.forwardingEmail)
      .filter((email): email is string => !!email);
  }

  async renameFolder(_folderId: string, _name: string): Promise<void> {
    this.logger.warn("Renaming folders is not supported for Gmail");
  }

  async deleteFolder(_folderId: string): Promise<void> {
    this.logger.warn("Deleting folders is not supported for Gmail");
  }

  async moveThreadToFolder(
    _threadId: string,
    _ownerEmail: string,
    _folderName: string,
  ): Promise<void> {
    this.logger.warn("Moving thread to folder is not supported for Gmail");
  }

  async getOrCreateFolderIdByName(_folderName: string): Promise<string> {
    this.logger.warn("Moving to folder is not supported for Gmail");
    return "";
  }

  async getSendAsAddresses(): Promise<SendAsAddress[]> {
    const sendAs = await this.getSendAs();
    return sendAs
      .filter((address) => address.isVerified)
      .map((address) => ({
        email: address.email,
        name: address.displayName,
        isDefault: address.isDefault,
        signature: address.signature || undefined,
      }));
  }

  async getSignatures(): Promise<EmailSignature[]> {
    const gmailSignatures = await getGmailSignatures(this.client);
    if (this.emailAccountId) {
      await setCachedGmailSendAs(
        this.emailAccountId,
        gmailSignatures,
        this.logger,
      );
    }
    this.sendAsPromise = Promise.resolve(gmailSignatures);
    return gmailSignatures.map((sig) => ({
      email: sig.email,
      signature: sig.signature,
      isDefault: sig.isDefault,
      displayName: sig.displayName,
    }));
  }

  async getInboxStats(): Promise<{ total: number; unread: number }> {
    const label = await getLabelById({ gmail: this.client, id: "INBOX" });
    return {
      total: label.messagesTotal ?? 0,
      unread: label.messagesUnread ?? 0,
    };
  }

  private async withRateLimitTracking<T>(
    source: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return withRateLimitRecording(
      {
        emailAccountId: this.emailAccountId,
        provider: "google",
        logger: this.logger,
        source: `gmail-provider/${source}`,
      },
      operation,
    );
  }

  private async getSelfEmailAddresses(userEmail: string): Promise<string[]> {
    try {
      const sendAs = await this.getSendAs();
      return extractUniqueEmailAddresses([
        userEmail,
        ...sendAs.map((address) => address.email),
      ]);
    } catch (error) {
      this.logger.warn("Failed to fetch Gmail send-as addresses", { error });
      return extractUniqueEmailAddresses([userEmail]);
    }
  }

  // Mail the user received at an alias is answered from that alias. Without
  // a From header Gmail would use the default address instead.
  private async getReplyFromAddress(email: ParsedMessage) {
    try {
      const sendAs = await this.getSendAsAddresses();
      const address = findReplySendAsAddress(
        [email.headers.to, email.headers.cc].filter(Boolean).join(", "),
        sendAs,
      );
      if (!address || address.isDefault) return;
      return formatSendAsAddress(address);
    } catch (error) {
      this.logger.warn("Failed to resolve the reply send-as address", {
        error,
      });
    }
  }

  private getRawLabels(): Promise<gmail_v1.Schema$Label[]> {
    this.labelsPromise ??= (async () => {
      if (this.emailAccountId) {
        const cached = await getCachedGmailLabels(
          this.emailAccountId,
          this.logger,
        );
        if (cached) return cached;
      }

      const labels =
        (await getLabels(this.client, { logger: this.logger })) || [];
      if (this.emailAccountId) {
        await setCachedGmailLabels(this.emailAccountId, labels, this.logger);
      }
      return labels;
    })().catch((error) => {
      this.labelsPromise = undefined;
      throw error;
    });

    return this.labelsPromise;
  }

  private async invalidateLabelsCache(): Promise<void> {
    this.labelsPromise = undefined;
    if (this.emailAccountId) {
      await invalidateCachedGmailLabels(this.emailAccountId, this.logger);
    }
  }

  private getSendAs(): Promise<GmailSignature[]> {
    this.sendAsPromise ??= (async () => {
      if (this.emailAccountId) {
        const cached = await getCachedGmailSendAs(
          this.emailAccountId,
          this.logger,
        );
        if (cached) return cached;
      }

      const sendAs = await getGmailSignatures(this.client);
      if (this.emailAccountId) {
        await setCachedGmailSendAs(this.emailAccountId, sendAs, this.logger);
      }
      return sendAs;
    })().catch((error) => {
      this.sendAsPromise = undefined;
      throw error;
    });

    return this.sendAsPromise;
  }
}

function searchLabelIds(options: {
  folder?: "spam" | "trash";
  labelIds?: string[];
}) {
  if (options.labelIds?.length) return options.labelIds;
  if (options.folder === "spam") return [GmailLabel.SPAM];
  if (options.folder === "trash") return [GmailLabel.TRASH];
  return [];
}

function gmailMailboxQuery(search: ProviderMailboxSearch): string {
  const parts: string[] = [];
  if (search.text) {
    const terms =
      search.text.match === "phrase"
        ? [search.text.value.trim()].filter(Boolean)
        : search.text.value.trim().split(/\s+/).filter(Boolean);
    for (const term of terms) {
      const literal = `"${term.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      parts.push(
        search.text.field === "any"
          ? literal
          : `${search.text.field}:${literal}`,
      );
    }
  }
  const mailboxQueries = {
    all: "",
    inbox: "in:inbox",
    sent: "in:sent",
    drafts: "in:drafts",
    spam: "in:spam",
    trash: "in:trash",
    archive: "-in:inbox -in:spam -in:trash",
    starred: "is:starred",
  };
  if (mailboxQueries[search.mailbox])
    parts.push(mailboxQueries[search.mailbox]);
  for (const role of search.excludedRoles ?? [])
    parts.push(`-in:${role === "draft" ? "drafts" : role}`);
  if (search.read !== undefined)
    parts.push(search.read ? "is:read" : "is:unread");
  if (search.starred !== undefined)
    parts.push(search.starred ? "is:starred" : "-is:starred");
  if (search.hasAttachment !== undefined)
    parts.push(search.hasAttachment ? "has:attachment" : "-has:attachment");
  return parts.join(" ");
}
