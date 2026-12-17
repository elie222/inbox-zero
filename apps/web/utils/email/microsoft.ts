import chunk from "lodash/chunk";
import type { ProviderMailboxSearch } from "@/utils/email/types";
import {
  type InboxMessageRefsPage,
  type InboxMessageRefsQuery,
  MAX_MESSAGE_REFS_PAGE_SIZE,
  outlookInboxRefsRequest,
  outlookRefsPath,
  senderDomain,
} from "@/utils/bulk-actions/message-refs";
import type { LocalMailSyncRequest } from "@/utils/actions/local-mail-sync.validation";
import type { LocalMailSyncResponse } from "@/utils/email/local-mail-sync-types";
import {
  getOutlookMailFoldersPage,
  getOutlookMailFolderChangesPage,
  getOutlookMailBackfillPage,
  getOutlookLocalMailMessage,
  resolveOutlookLocalMailFolderIds,
} from "@/utils/outlook/local-mail-sync";
import {
  matchesSenderFilter,
  matchesSubjectFilter,
} from "@/utils/split-inbox/sender-filter";
import { DraftNotFoundError, isOutlookItemNotFoundError } from "@/utils/error";
import type { Message } from "@microsoft/microsoft-graph-types";
import type { OutlookClient } from "@/utils/outlook/client";
import type { ParsedMessage } from "@/utils/types";
import type { Attachment as MailAttachment } from "nodemailer/lib/mailer";
import { toMailerAttachments } from "@/utils/types/mail";
import {
  getMessage,
  getRawMessage,
  getRawMessagePrefix,
  queryBatchMessages,
  queryMessagesWithAttachments,
  getCategoryMap,
  getFolderIds,
  convertMessage,
  MESSAGE_LIST_SELECT_FIELDS,
  MESSAGE_SELECT_FIELDS,
  sanitizeKqlValue,
} from "@/utils/outlook/message";
import {
  getLabels,
  getLabel,
  createLabel,
  getOrCreateInboxZeroLabel,
  getLabelById,
  OUTLOOK_COLOR_MAP,
} from "@/utils/outlook/label";
import type { InboxZeroLabel, LabelColorName } from "@/utils/label";
import type { ThreadsQuery } from "@/utils/threads/validation";
import {
  compileOutlookThreadSearch,
  isEmptyOutlookSearch,
  type CompiledOutlookSearch,
} from "@/utils/outlook/thread-search-query";
import { getLatestNonDraftMessage } from "@/utils/email/latest-message";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import {
  draftEmail,
  forwardEmail,
  replyToEmail,
  sendEmailWithPlainText,
  sendEmailWithHtml,
} from "@/utils/outlook/mail";
import {
  archiveThread,
  markReadThread,
  markStarredMessage,
  removeThreadLabel,
  returnSentConversationToInbox,
  unarchiveThread,
  untrashThread,
  updateMessageCategories,
} from "@/utils/outlook/label";
import { getOutlookMessageTimesFromSender } from "@/utils/outlook/message-times";
import { trashThread } from "@/utils/outlook/trash";
import { listThreadMessages } from "@/utils/outlook/thread-helpers";
import { markNotSpam, markSpam } from "@/utils/outlook/spam";
import { handlePreviousDraftDeletion } from "@/utils/ai/choose-rule/draft-management";
import { type Logger, createScopedLogger } from "@/utils/logger";
import {
  getThreadMessages,
  getThreadsFromSenderWithSubject,
} from "@/utils/outlook/thread";
import {
  getOutlookAttachment,
  getOutlookAttachmentStream,
} from "@/utils/outlook/attachment";
import {
  getDraft,
  getDraftReference,
  deleteDraft,
  sendDraft,
} from "@/utils/outlook/draft";
import {
  getFiltersList,
  createFilter,
  deleteFilter,
  createAutoArchiveFilter,
  createBlockFilter,
  hasFilter,
} from "@/utils/outlook/filter";
import { queryMessagesWithFilters } from "@/utils/outlook/message";
import {
  GraphPagination,
  resolveMicrosoftGraphNextLink,
} from "@/utils/outlook/page-token";
import type {
  EmailProvider,
  EmailThread,
  EmailLabel,
  EmailFilter,
  EmailSignature,
  EmailFolderCount,
  SentMessagePage,
  BulkArchiveThread,
  BulkArchiveResult,
  EmailLabelColor,
  EmailLabelUpdate,
  GetThreadOptions,
  SendEmailOptions,
  DraftAttachmentUploadStart,
} from "@/utils/email/types";
import type { SendAsAddress } from "@/utils/email/send-as";
import type { DraftAttachmentMetadata } from "@/utils/actions/draft-attachments.validation";
import { assertDraftAttachmentLimits } from "@/utils/email/draft-attachment-upload";
import {
  addOutlookDraftAttachment,
  createOutlookDraftAttachmentUploadSession,
  listOutlookDraftAttachments,
  removeOutlookDraftAttachment,
} from "@/utils/outlook/draft-attachments";
import type { SendEmailBody } from "@/utils/types/mail";
import {
  getDefaultOutlookCategoryColor,
  getOutlookCategoryPreset,
} from "@/utils/outlook/category-colors";
import { unwatchOutlook, watchOutlook } from "@/utils/outlook/watch";
import {
  encodeODataFilter,
  escapeODataString,
} from "@/utils/outlook/odata-escape";
import { OutlookLabel } from "@/utils/outlook/constants";
import { resolveOutlookCategoryName } from "@/utils/outlook/search-scope";
import {
  extractEmailAddress,
  getSearchTermForSender,
  splitRecipientList,
} from "@/utils/email";
import {
  getOrCreateOutlookFolderIdByName,
  getOutlookFolderTree,
  getOutlookChildFolders,
  flattenOutlookFolders,
  addOutlookSystemFolderTypes,
  deleteOutlookFolder,
  renameOutlookFolder,
} from "@/utils/outlook/folders";
import { extractSignatureFromHtml } from "@/utils/email/signature-extraction";
import {
  getThreadParticipantMessagesInBatches,
  moveMessagesForSenders,
  moveThreadsInBatches,
} from "@/utils/outlook/batch";
import {
  extractErrorInfo,
  isRetryableError,
  withMicrosoftGraphRetry,
  withMicrosoftGraphWriteRetry,
} from "@/utils/outlook/retry";
import { isMicrosoftEmulationEnabled } from "@/utils/outlook/oauth";
import { shouldSkipAutoDraft } from "@/utils/auto-draft";
import { getOutlookMailboxSyncPage } from "@/utils/outlook/mailbox-sync";
import { requireSentMessageId } from "@/utils/email/sent-message-id";
import { searchContacts } from "@/utils/outlook/contact";
import { mapWithConcurrency } from "@/utils/async";

const REPLY_SEARCH_MAX_PAGES = 3;

export class OutlookProvider implements EmailProvider {
  readonly name = "microsoft";
  readonly localMailSyncStrategy = "folder-delta";
  private readonly client: OutlookClient;
  private readonly logger: Logger;

  constructor(client: OutlookClient, logger?: Logger) {
    this.client = client;
    this.logger = (logger || createScopedLogger("outlook-provider")).with({
      provider: "microsoft",
    });
  }

  toJSON() {
    return { name: this.name, type: "OutlookProvider" };
  }

  async countMessages({
    folderId,
    labelId,
  }: {
    folderId?: string;
    labelId?: string;
  }): Promise<number> {
    const categoryName = await resolveOutlookCategoryName({
      emailProvider: this,
      categoryName: labelId,
    });
    const response = await withMicrosoftGraphRetry(() => {
      let request = this.client
        .getClient()
        .api(
          folderId
            ? `/me/mailFolders/${encodeURIComponent(folderId)}/messages`
            : "/me/messages",
        )
        .count(true)
        .select("id")
        .top(1);
      if (categoryName) {
        request = request.filter(
          encodeODataFilter(
            `categories/any(c:c eq '${escapeODataString(categoryName)}')`,
          ),
        );
      }
      return request.get();
    }, this.logger);

    const count = response["@odata.count"];
    if (
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 0
    ) {
      throw new Error("Outlook did not return an exact message count");
    }
    return count;
  }

  async getThreads(folderId?: string): Promise<EmailThread[]> {
    const messages = await this.getMessages({ folderId });
    const threadMap = new Map<string, ParsedMessage[]>();

    messages.forEach((message) => {
      const threadId = message.threadId;
      if (!threadMap.has(threadId)) {
        threadMap.set(threadId, []);
      }
      threadMap.get(threadId)!.push(message);
    });

    return Array.from(threadMap.entries()).map(([id, messages]) => ({
      id,
      messages,
      snippet: messages[0]?.snippet || "",
    }));
  }

  async getThread(
    threadId: string,
    options?: GetThreadOptions,
  ): Promise<EmailThread> {
    try {
      const messages = await getThreadMessages(
        threadId,
        this.client,
        this.logger,
        options,
      );

      return {
        id: threadId,
        messages,
        snippet: messages.at(-1)?.snippet || "",
      };
    } catch (error) {
      const context = {
        threadId,
        error,
        // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
        errorCode: (error as any)?.code,
      };
      if (isRetryableError(extractErrorInfo(error)).isRateLimit) {
        this.logger.warn("getThread failed", context);
      } else {
        this.logger.error("getThread failed", context);
      }
      throw error;
    }
  }

  async getLabels(_options?: {
    includeHidden?: boolean;
  }): Promise<EmailLabel[]> {
    const labels = await getLabels(this.client);
    return labels.map((label) => ({
      id: label.id || "",
      name: label.displayName || "",
      type: "user",
      color: mapOutlookPresetColor(label.color),
    }));
  }

  async getLabelById(labelId: string): Promise<EmailLabel | null> {
    const labels = await this.getLabels();
    return labels.find((label) => label.id === labelId) || null;
  }

  async getLabelByName(name: string): Promise<EmailLabel | null> {
    const category = await getLabel({ client: this.client, name });
    if (!category) return null;
    return {
      id: category.id || "",
      name: category.displayName || "",
      type: "user",
      color: mapOutlookPresetColor(category.color),
    };
  }

  private async resolveCategoryWithFallback(
    labelId: string,
    labelName: string | null,
  ): Promise<{ category: EmailLabel | null; usedFallback: boolean }> {
    let category = await this.getLabelById(labelId);
    let usedFallback = false;

    if (!category && labelName) {
      this.logger.warn("Category not found by ID, trying by name", {
        labelId,
        labelName,
      });
      category = await this.getLabelByName(labelName);
      usedFallback = true;
    }

    return { category, usedFallback };
  }

  async getMessage(
    messageId: string,
    options?: {
      includeCalendarContent?: boolean;
      format?: "full" | "metadata";
    },
  ): Promise<ParsedMessage> {
    return getMessage(messageId, this.client, this.logger, options);
  }

  async getMessageSource(messageId: string): Promise<Buffer> {
    return getRawMessage(messageId, this.client, this.logger);
  }

  async getMessageSourcePrefix(messageId: string, maxBytes: number) {
    return getRawMessagePrefix(messageId, maxBytes, this.client, this.logger);
  }

  async getMessageByRfc822MessageId(
    rfc822MessageId: string,
  ): Promise<ParsedMessage | null> {
    const cleanMessageId = rfc822MessageId.trim().replace(/^<|>$/g, "");
    const messageIdWithBrackets = `<${cleanMessageId}>`;

    const response = await this.client
      .getClient()
      .api("/me/messages")
      .filter(
        encodeODataFilter(
          `internetMessageId eq '${escapeODataString(messageIdWithBrackets)}'`,
        ),
      )
      .top(1)
      .get();

    const message = response.value?.[0];
    if (!message) {
      return null;
    }

    const folderIds = await getFolderIds(this.client, this.logger, {
      includeDrafts: false,
    });
    return convertMessage(message, folderIds);
  }

  private async getMessages({
    searchQuery,
    maxResults = 50,
    folderId,
  }: {
    searchQuery?: string;
    folderId?: string;
    maxResults?: number;
  }): Promise<ParsedMessage[]> {
    const allMessages: ParsedMessage[] = [];
    const pagination = new GraphPagination();
    let pageToken: string | undefined;
    const pageSize = 20; // Outlook API limit

    while (allMessages.length < maxResults) {
      const response = await queryBatchMessages(
        this.client,
        {
          searchQuery,
          folderId,
          maxResults: Math.min(pageSize, maxResults - allMessages.length),
          pageToken,
        },
        this.logger,
      );

      const messages = response.messages || [];
      allMessages.push(...messages);

      // If we got fewer messages than requested, we've reached the end
      if (messages.length < pageSize) {
        break;
      }

      pageToken = pagination.next(response.nextPageToken);
      if (!pageToken) break;
    }

    return allMessages;
  }

  async getSentMessages(maxResults = 20): Promise<ParsedMessage[]> {
    const folderIds = await getFolderIds(this.client, this.logger, {
      includeDrafts: false,
    });

    const response: { value: Message[] } = await withMicrosoftGraphRetry(
      () =>
        this.client
          .getClient()
          .api("/me/mailFolders/sentitems/messages")
          .select(MESSAGE_SELECT_FIELDS)
          .top(maxResults)
          .orderby("sentDateTime desc")
          .get(),
      this.logger,
    );

    return (response.value || [])
      .filter((message: Message) => !message.isDraft)
      .map((message: Message) => convertMessage(message, folderIds));
  }

  async getInboxMessages(maxResults = 20): Promise<ParsedMessage[]> {
    const folderIds = await getFolderIds(this.client, this.logger, {
      includeDrafts: false,
    });

    const response: { value: Message[] } = await withMicrosoftGraphRetry(
      () =>
        this.client
          .getClient()
          .api("/me/mailFolders/inbox/messages")
          .select(MESSAGE_SELECT_FIELDS)
          .top(maxResults)
          .orderby("receivedDateTime desc")
          .get(),
      this.logger,
    );

    return (response.value || [])
      .filter((message: Message) => !message.isDraft)
      .map((message: Message) => convertMessage(message, folderIds));
  }

  async getSentMessageIds(options: {
    maxResults: number;
    after?: Date;
    before?: Date;
    pageToken?: string;
  }): Promise<SentMessagePage> {
    const { maxResults, after, before, pageToken } = options;

    const buildRequest = () => {
      // The nextLink already encodes top/skip/filter from the original request.
      const nextLink = resolveMicrosoftGraphNextLink(pageToken);
      if (nextLink) {
        return this.client.getClient().api(nextLink);
      }

      const filters: string[] = [];
      if (after) filters.push(`sentDateTime ge ${after.toISOString()}`);
      if (before) filters.push(`sentDateTime le ${before.toISOString()}`);

      let request = this.client
        .getClient()
        .api("/me/mailFolders/sentitems/messages")
        .select("id,conversationId")
        .top(maxResults)
        .orderby("sentDateTime desc");

      if (filters.length) {
        request = request.filter(encodeODataFilter(filters.join(" and ")));
      }

      return request;
    };

    const response: {
      value?: { id?: string; conversationId?: string }[];
      "@odata.nextLink"?: string;
    } = await withMicrosoftGraphRetry(() => buildRequest().get(), this.logger);

    return {
      messages: (response.value || []).flatMap((m) =>
        m.id && m.conversationId
          ? [{ id: m.id, threadId: m.conversationId }]
          : [],
      ),
      nextPageToken: new GraphPagination(pageToken).next(
        response["@odata.nextLink"],
      ),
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
    const client = this.client.getClient();

    // Build Microsoft Graph API filter (only exclusions here; folder is scoped via endpoint)
    const filters: string[] = [];

    // Add exclusion filters for TO emails
    for (const email of excludeToEmails) {
      const escapedEmail = escapeODataString(email);
      filters.push(
        `not (toRecipients/any(r: r/emailAddress/address eq '${escapedEmail}'))`,
      );
    }

    // Add exclusion filters for FROM emails
    for (const email of excludeFromEmails) {
      const escapedEmail = escapeODataString(email);
      filters.push(`not (from/emailAddress/address eq '${escapedEmail}')`);
    }

    const filter = filters.length ? filters.join(" and ") : undefined;

    // Get messages from Microsoft Graph API (well-known Sent Items folder)
    let request = client
      .api("/me/mailFolders/sentitems/messages")
      .select(MESSAGE_SELECT_FIELDS)
      .top(maxResults)
      .orderby("sentDateTime desc");

    if (filter) {
      request = request.filter(encodeODataFilter(filter));
    }

    const response = await request.get();

    // Group messages by conversationId to create minimal threads (like original Gmail implementation)
    const threadMap = new Map<string, string>();

    for (const message of response.value) {
      const conversationId = message.conversationId;
      if (!conversationId) continue;

      // Only keep the first snippet per thread (like Gmail's minimal thread approach)
      if (!threadMap.has(conversationId)) {
        threadMap.set(conversationId, message.bodyPreview || "");
      }
    }

    // Convert to EmailThread format (minimal, no messages - consumer will call getThreadMessages if needed)
    return Array.from(threadMap.entries()).map(([id, snippet]) => ({
      id,
      snippet,
      messages: [], // Empty - consumer will call getThreadMessages(id) if needed
    }));
  }

  async archiveThread(threadId: string, ownerEmail: string): Promise<void> {
    await archiveThread({
      client: this.client,
      threadId,
      ownerEmail,
      actionSource: "automation",
      folderId: "archive",
      logger: this.logger,
    });
  }

  async archiveThreadWithLabel(
    threadId: string,
    ownerEmail: string,
  ): Promise<void> {
    await archiveThread({
      client: this.client,
      threadId,
      ownerEmail,
      actionSource: "user",
      folderId: "archive",
      logger: this.logger,
    });
  }

  async unarchiveThread(
    threadId: string,
    options?: { archiveFolderId: string },
  ): Promise<void> {
    await unarchiveThread({
      client: this.client,
      threadId,
      archiveFolderId: options?.archiveFolderId,
      logger: this.logger,
    });
  }

  async returnSentConversationToInbox(threadId: string) {
    return returnSentConversationToInbox({
      client: this.client,
      threadId,
      logger: this.logger,
    });
  }

  async getMessageTimesFromSender(options: {
    senderEmail: string;
    maxResults: number;
    after?: Date;
  }) {
    return getOutlookMessageTimesFromSender(this.client, options, this.logger);
  }

  async untrashThread(threadId: string): Promise<void> {
    await untrashThread({
      client: this.client,
      threadId,
      logger: this.logger,
    });
  }

  async bulkArchiveThreads(
    threads: BulkArchiveThread[],
    ownerEmail: string,
  ): Promise<BulkArchiveResult> {
    return moveThreadsInBatches({
      client: this.client,
      threads,
      destinationId: "archive",
      ownerEmail,
      logger: this.logger,
    });
  }

  async trashThread(
    threadId: string,
    ownerEmail: string,
    actionSource: "user" | "automation",
  ): Promise<void> {
    await trashThread({
      client: this.client,
      threadId,
      ownerEmail,
      actionSource,
      logger: this.logger,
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
    let { category, usedFallback } = await this.resolveCategoryWithFallback(
      labelId,
      labelName,
    );

    if (!category) {
      if (!labelName) {
        this.logger.warn(
          "Category was deleted but labelName is not available for recreation. Skipping label action.",
          { labelId },
        );
        return {};
      }
      // mirror Gmail: recreate the deleted category by name and continue
      this.logger.warn("Category was deleted, recreating by name", {
        labelId,
        labelName,
      });
      category = await this.createLabel(labelName);
      usedFallback = true;
    }

    const categoryName = category.name;
    const applied = await updateMessageCategories({
      client: this.client,
      messageId,
      update: (categories) =>
        categories.includes(categoryName)
          ? categories
          : [...categories, categoryName],
      logger: this.logger,
    });

    if (applied) {
      this.logger.info("Label applied", { labelId: category.id });
    } else {
      this.logger.info("Label already present, skipped", {
        labelId: category.id,
      });
    }

    return {
      usedFallback,
      actualLabelId: category.id || undefined,
    };
  }

  async starMessage(messageId: string): Promise<void> {
    await markStarredMessage({
      client: this.client,
      messageId,
      logger: this.logger,
    });
  }

  async getDraft(draftId: string, options?: { includeAttachments?: boolean }) {
    return getDraft({
      client: this.client,
      draftId,
      logger: this.logger,
      includeAttachments: options?.includeAttachments,
    });
  }

  async getDraftReferenceForMessage(messageId: string) {
    return getDraftReference({
      client: this.client,
      messageId,
      logger: this.logger,
    });
  }

  async deleteDraft(draftId: string, version?: string): Promise<boolean> {
    const draftReference = version
      ? { id: draftId, version }
      : await this.getDraftReferenceForMessage(draftId);
    if (!draftReference) return false;

    return deleteDraft({
      client: this.client,
      draftId: draftReference.id,
      version: draftReference.version,
      logger: this.logger,
    });
  }

  async sendDraft(
    draftId: string,
  ): Promise<{ messageId: string; threadId: string }> {
    return sendDraft({ client: this.client, draftId, logger: this.logger });
  }

  async createDraft(params: {
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    messageHtml: string;
    replyToMessageId?: string;
    forwardedMessageId?: string;
  }): Promise<{ id: string }> {
    this.logger.info("Creating draft", {
      replyToMessageId: params.replyToMessageId,
      forwardedMessageId: params.forwardedMessageId,
    });
    // Left out when empty so creating never clears what the source message set.
    const recipients = {
      ...(params.to.trim()
        ? { toRecipients: toGraphRecipients(params.to, this.logger) }
        : {}),
      ...(params.cc?.trim()
        ? { ccRecipients: toGraphRecipients(params.cc, this.logger) }
        : {}),
      ...(params.bcc?.trim()
        ? { bccRecipients: toGraphRecipients(params.bcc, this.logger) }
        : {}),
    };

    // Replies thread through createReply. A forward is drafted from the
    // forwarded message so it keeps its conversation and files.
    let sourceAction: string | undefined;
    if (params.replyToMessageId)
      sourceAction = `/me/messages/${encodeURIComponent(params.replyToMessageId)}/createReply`;
    else if (params.forwardedMessageId)
      sourceAction = `/me/messages/${encodeURIComponent(params.forwardedMessageId)}/createForward`;
    if (sourceAction) {
      const action = sourceAction;
      const draft = await withMicrosoftGraphWriteRetry(
        () => this.client.getClient().api(action).post({}),
        this.logger,
      );

      // Update the draft with our content
      await withMicrosoftGraphWriteRetry(
        () =>
          this.client
            .getClient()
            .api(`/me/messages/${draft.id}`)
            .patch({
              body: { contentType: "html", content: params.messageHtml },
              subject: params.subject,
              ...recipients,
            }),
        this.logger,
      );

      this.logger.info("Created threaded draft", { draftId: draft.id });
      return { id: draft.id };
    }

    // Otherwise create standalone draft
    const draft = await withMicrosoftGraphWriteRetry(
      () =>
        this.client
          .getClient()
          .api("/me/messages")
          .post({
            subject: params.subject,
            body: { contentType: "html", content: params.messageHtml },
            ...recipients,
          }),
      this.logger,
    );

    this.logger.info("Created standalone draft", { draftId: draft.id });
    return { id: draft.id };
  }

  async updateDraft(
    draftId: string,
    params: {
      messageHtml?: string;
      subject?: string;
      to?: string;
      cc?: string;
      bcc?: string;
    },
  ): Promise<void> {
    this.logger.info("Updating draft", { draftId });

    const draft = await this.getDraftReferenceForMessage(draftId);
    if (!draft)
      throw new DraftNotFoundError("Could not find this draft to update.");

    const body: Partial<Message> = {};
    if (params.messageHtml !== undefined) {
      body.body = { contentType: "html", content: params.messageHtml };
    }
    if (params.subject !== undefined) {
      body.subject = params.subject;
    }

    if (params.to !== undefined)
      body.toRecipients = toGraphRecipients(params.to, this.logger);
    if (params.cc !== undefined)
      body.ccRecipients = toGraphRecipients(params.cc, this.logger);
    if (params.bcc !== undefined)
      body.bccRecipients = toGraphRecipients(params.bcc, this.logger);

    await withMicrosoftGraphWriteRetry(
      () =>
        this.client
          .getClient()
          .api(`/me/messages/${draftId}`)
          .header("If-Match", draft.version)
          .patch(body),
      this.logger,
    );

    this.logger.info("Draft updated", { draftId });
  }

  async getDraftAttachments(draftId: string) {
    const attachments = await listOutlookDraftAttachments({
      client: this.client,
      draftId,
      logger: this.logger,
    });
    return attachments ? { messageId: draftId, attachments } : null;
  }

  async addDraftAttachment(
    draftId: string,
    attachment: DraftAttachmentMetadata & { content: Buffer },
  ) {
    const { attachments } = await this.getEditableDraftAttachments(draftId);
    assertDraftAttachmentLimits(attachments, attachment.size);
    const attachmentId = await addOutlookDraftAttachment({
      client: this.client,
      draftId,
      attachment,
      logger: this.logger,
    });
    return { ...(await this.listDraftAttachments(draftId)), attachmentId };
  }

  async removeDraftAttachment(draftId: string, attachmentId: string) {
    await this.getEditableDraftAttachments(draftId);
    await removeOutlookDraftAttachment({
      client: this.client,
      draftId,
      attachmentId,
      logger: this.logger,
    });
    return this.listDraftAttachments(draftId);
  }

  async startDraftAttachmentUpload(
    draftId: string,
    attachment: DraftAttachmentMetadata,
  ): Promise<DraftAttachmentUploadStart> {
    const { attachments } = await this.getEditableDraftAttachments(draftId);
    assertDraftAttachmentLimits(attachments, attachment.size);
    const uploadUrl = await createOutlookDraftAttachmentUploadSession({
      client: this.client,
      draftId,
      attachment,
      logger: this.logger,
    });
    return { type: "provider-url", uploadUrl };
  }

  // Graph also changes attachments on sent and received mail, so changes
  // first confirm the message is a draft.
  private async getEditableDraftAttachments(draftId: string) {
    if (!(await this.getDraftReferenceForMessage(draftId)))
      throw new DraftNotFoundError("Could not find this draft in Outlook.");
    return this.listDraftAttachments(draftId);
  }

  private async listDraftAttachments(draftId: string) {
    const result = await this.getDraftAttachments(draftId);
    if (!result)
      throw new DraftNotFoundError("Could not find this draft in Outlook.");
    return result;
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
    if (shouldSkipAutoDraft({ logger: this.logger, source: "microsoft" })) {
      return { draftId: "" };
    }

    this.logger.info("Creating Outlook draft", {
      hasExecutedRule: Boolean(executedRule),
      contentLength: args.content?.length,
    });

    if (executedRule) {
      // Run draft creation and previous draft deletion in parallel
      const [result] = await Promise.all([
        draftEmail(this.client, email, args, userEmail, this.logger),
        handlePreviousDraftDeletion({
          client: this,
          executedRule,
          logger: this.logger,
        }),
      ]);

      this.logger.info("Outlook draft created successfully", {
        draftId: result.id,
      });
      return { draftId: result.id || "" };
    } else {
      const result = await draftEmail(
        this.client,
        email,
        args,
        userEmail,
        this.logger,
      );

      this.logger.info("Outlook draft created successfully", {
        draftId: result.id,
      });
      return { draftId: result.id || "" };
    }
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
      this.logger,
      options,
    );
    return { messageId: requireSentMessageId(result.id) };
  }

  async sendEmail(args: {
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    messageText: string;
    attachments?: MailAttachment[];
  }): Promise<{ messageId: string }> {
    const result = await sendEmailWithPlainText(this.client, args, this.logger);
    return { messageId: requireSentMessageId(result.id) };
  }

  async sendEmailWithHtml(body: SendEmailBody, options?: SendEmailOptions) {
    const result = await sendEmailWithHtml(
      this.client,
      {
        ...body,
        attachments: toMailerAttachments(body.attachments),
      },
      this.logger,
      options,
    );
    return {
      messageId: result.id || "",
      threadId: result.conversationId || "",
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
    const result = await forwardEmail(
      this.client,
      { messageId: email.id, ...args },
      this.logger,
    );
    return { messageId: requireSentMessageId(result.id) };
  }

  async markSpam(threadId: string): Promise<void> {
    await markSpam(this.client, threadId, this.logger);
  }

  async markNotSpam(threadId: string): Promise<void> {
    await markNotSpam(this.client, threadId, this.logger);
  }

  async markRead(threadId: string): Promise<void> {
    await markReadThread({
      client: this.client,
      threadId,
      read: true,
      logger: this.logger,
    });
  }

  async markReadMessage(messageId: string): Promise<void> {
    await this.client.getClient().api(`/me/messages/${messageId}`).patch({
      isRead: true,
    });
  }

  async blockUnsubscribedEmail(messageId: string): Promise<void> {
    await this.archiveMessage(messageId);
    await this.markReadMessage(messageId);
  }

  async getThreadMessages(threadId: string): Promise<ParsedMessage[]> {
    try {
      const messages = await getThreadMessages(
        threadId,
        this.client,
        this.logger,
      );
      return messages;
    } catch (error) {
      // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
      const err = error as any;
      const context = {
        threadId,
        error,
        errorCode: err?.code,
      };
      if (isRetryableError(extractErrorInfo(error)).isRateLimit) {
        this.logger.warn("getThreadMessages failed", context);
      } else {
        this.logger.error("getThreadMessages failed", context);
      }
      throw error;
    }
  }

  async getThreadMessagesInInbox(threadId: string): Promise<ParsedMessage[]> {
    try {
      const folderIds = await getFolderIds(this.client, this.logger, {
        includeDrafts: false,
      });
      const inboxFolderId = folderIds.inbox;

      if (!inboxFolderId) {
        throw new Error("Could not resolve inbox folder ID");
      }

      const threadMessages = await listThreadMessages({
        client: this.client,
        threadId,
        select: "id",
        folderId: inboxFolderId,
        logger: this.logger,
      });

      // Convert to ParsedMessage format using existing helper
      const messages: ParsedMessage[] = [];

      for (const message of threadMessages) {
        try {
          // Use the existing getMessage function to properly parse each message
          const parsedMessage = await getMessage(
            message.id,
            this.client,
            this.logger,
          );
          messages.push(parsedMessage);
        } catch (error) {
          this.logger.warn("Failed to parse message in inbox thread", {
            error,
            messageId: message.id,
            threadId,
          });
        }
      }

      // Sort messages by receivedDateTime in ascending order (oldest first) to avoid "restriction or sort order is too complex" error
      return messages.sort((a, b) => {
        const dateA = new Date(a.date || 0).getTime();
        const dateB = new Date(b.date || 0).getTime();
        return dateA - dateB; // asc order (oldest first)
      });
    } catch (error) {
      this.logger.error("Error fetching inbox thread messages", {
        error,
        threadId,
      });
      throw error;
    }
  }

  async removeThreadLabel(threadId: string, labelId: string): Promise<void> {
    // Get the label to convert ID to name (Outlook uses names)
    // NOTE: if we have name already, we can skip this step. But because we let users use custom ids and we're not storing the custom category name, we need to first fetch the name.
    try {
      const label = await getLabelById({ client: this.client, id: labelId });
      const categoryName = label.displayName || "";

      await removeThreadLabel({
        client: this.client,
        threadId,
        categoryName,
        logger: this.logger,
      });
    } catch (error) {
      // If label doesn't exist (404), that's okay - nothing to remove
      if (
        (error as { statusCode?: number; code?: string }).statusCode === 404 ||
        (error as { statusCode?: number; code?: string }).code ===
          "CategoryNotFound"
      ) {
        this.logger.info("Label not found, skipping removal", {
          threadId,
          labelId,
        });
        return;
      }
      throw error;
    }
  }

  async removeThreadLabels(
    threadId: string,
    labelIds: string[],
  ): Promise<void> {
    if (!labelIds.length) return;

    const [allLabels, messages] = await Promise.all([
      this.getLabels(),
      listThreadMessages<{ id: string; categories?: string[] }>({
        client: this.client,
        threadId,
        select: "id,categories",
        logger: this.logger,
      }),
    ]);

    const labelIdsSet = new Set(labelIds);
    const removeCategoryNames = allLabels
      .filter((label) => labelIdsSet.has(label.id))
      .map((label) => label.name);

    if (!removeCategoryNames.length) return;

    const messagesWithCategories = messages.filter((message) =>
      message.categories?.some((cat) => removeCategoryNames.includes(cat)),
    );

    for (const message of messagesWithCategories) {
      await updateMessageCategories({
        client: this.client,
        messageId: message.id,
        update: (categories) =>
          categories.filter((cat) => !removeCategoryNames.includes(cat)),
        logger: this.logger,
      });
    }
  }

  async createLabel(name: string): Promise<EmailLabel> {
    const label = await createLabel({
      client: this.client,
      name,
      logger: this.logger,
    });

    return {
      id: label.id || "",
      name: label.displayName || label.id || "",
      type: "user",
    };
  }

  async deleteLabel(labelId: string): Promise<void> {
    try {
      await withMicrosoftGraphRetry(
        () =>
          this.client
            .getClient()
            .api(`/me/outlook/masterCategories/${encodeURIComponent(labelId)}`)
            .delete(),
        this.logger,
      );
    } catch (error) {
      if (extractErrorInfo(error).status !== 404) throw error;
      this.logger.info("Category was already deleted", { labelId });
    }
    this.client.invalidateCategoryMapCache();
  }

  getDefaultLabelColor(colorName: LabelColorName): EmailLabelColor {
    return {
      backgroundColor:
        OUTLOOK_COLOR_MAP[getDefaultOutlookCategoryColor(colorName)],
      textColor: "#000000",
    };
  }

  async updateLabel(labelId: string, update: EmailLabelUpdate): Promise<void> {
    if (update.name)
      throw new Error("Microsoft category names cannot be changed");
    if (update.labelListVisibility || update.messageListVisibility)
      throw new Error("Microsoft categories have no visibility settings");
    if (!update.color) throw new Error("Microsoft category color is required");
    const color = getOutlookCategoryPreset(update.color.backgroundColor);
    if (!color) throw new Error("Unsupported Microsoft category color");

    await withMicrosoftGraphWriteRetry(
      () =>
        this.client
          .getClient()
          .api(`/me/outlook/masterCategories/${encodeURIComponent(labelId)}`)
          .patch({ color }),
      this.logger,
    );
    this.client.invalidateCategoryMapCache();
  }

  async getOrCreateInboxZeroLabel(key: InboxZeroLabel): Promise<EmailLabel> {
    const label = await getOrCreateInboxZeroLabel({
      client: this.client,
      key,
      logger: this.logger,
    });
    return {
      id: label.id || "",
      name: label.displayName || label.id || "",
      type: "user",
    };
  }

  async getOriginalMessage(
    originalMessageId: string | undefined,
  ): Promise<ParsedMessage | null> {
    if (!originalMessageId) return null;
    try {
      return await this.getMessage(originalMessageId);
    } catch {
      return null;
    }
  }

  async getFiltersList(): Promise<EmailFilter[]> {
    try {
      const response = await getFiltersList({
        client: this.client,
        logger: this.logger,
      });

      const mappedFilters = (response.value || []).map((filter) => {
        const mappedFilter = {
          id: filter.id || "",
          name: filter.displayName || undefined,
          criteria: {
            from: filter.conditions?.senderContains?.[0] || undefined,
          },
          action: {
            addLabelIds: filter.actions?.assignCategories || undefined,
            removeLabelIds: filter.actions?.moveToFolder
              ? ["INBOX"]
              : undefined,
          },
        };
        return mappedFilter;
      });

      return mappedFilters;
    } catch (error) {
      this.logger.error("Error in Outlook getFiltersList", { error });
      throw error;
    }
  }

  async createFilter(options: {
    from: string;
    addLabelIds?: string[];
    removeLabelIds?: string[];
  }) {
    return createFilter({
      client: this.client,
      ...options,
      logger: this.logger,
    });
  }

  async createAutoArchiveFilter(options: { from: string; labelName?: string }) {
    return createAutoArchiveFilter({
      client: this.client,
      from: options.from,
      labelName: options.labelName,
      logger: this.logger,
    });
  }

  async createBlockFilter(options: { from: string }) {
    return createBlockFilter({
      client: this.client,
      from: options.from,
      logger: this.logger,
    });
  }

  async deleteFilter(id: string) {
    return deleteFilter({ client: this.client, id, logger: this.logger });
  }

  async hasFilter(id: string) {
    return hasFilter({ client: this.client, id });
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
    this.logger.info("getMessagesWithPagination called", {
      maxResults: options.maxResults,
      pageToken: options.pageToken,
      before: options.before?.toISOString(),
      after: options.after?.toISOString(),
    });
    this.logger.trace("getMessagesWithPagination query", {
      query: options.query,
    });

    // IMPORTANT: This is intentionally lossy!
    // Gmail-style prefixes like "subject:" can't be translated to Microsoft Graph because:
    // 1. $filter with contains(subject, ...) can't be combined with $search or date filters
    //    (causes "InefficientFilter" error)
    // 2. $search doesn't support field-specific syntax like "subject:term"
    //
    // We strip the prefixes and use plain $search which searches subject AND body.
    // This is broader than intended but still finds relevant messages.
    // If subject-specific search is needed in the future, add a dedicated method
    // that uses only $filter without $search or date filters.
    function stripGmailPrefixes(query: string): string {
      return query
        .replace(/\b(subject|from|to|label):(?:"[^"]*"|\S+)/gi, (match) => {
          // Extract the value without the prefix for searching
          const colonIndex = match.indexOf(":");
          const value = match.slice(colonIndex + 1);
          // Remove quotes if present
          return value.replace(/^"|"$/g, "");
        })
        .replace(/\s+/g, " ")
        .trim();
    }

    const searchQuery = stripGmailPrefixes(options.query || "");

    let folderId = options.folderId;
    if (options.inboxOnly) {
      const folderIds = await getFolderIds(this.client, this.logger, {
        includeDrafts: Boolean(options.includeDrafts),
      });
      folderId = folderIds.inbox;
    }

    // Build date filter for Outlook (no quotes for DateTimeOffset comparison)
    const dateFilters: string[] = [];
    if (options.before) {
      dateFilters.push(`receivedDateTime lt ${options.before.toISOString()}`);
    }
    if (options.after) {
      dateFilters.push(`receivedDateTime gt ${options.after.toISOString()}`);
    }

    this.logger.info("Calling queryBatchMessages", {
      dateFilters,
      maxResults: options.maxResults || 20,
      pageToken: options.pageToken,
    });
    this.logger.trace("Search query", {
      searchQuery: searchQuery || undefined,
    });

    const response = await queryBatchMessages(
      this.client,
      {
        searchQuery: searchQuery || undefined,
        dateFilters,
        maxResults: options.maxResults || 20,
        pageToken: options.pageToken,
        folderId,
        includeDrafts: options.includeDrafts,
      },
      this.logger,
    );

    const filteredMessages = options.unreadOnly
      ? response.messages.filter((message) =>
          message.labelIds?.some(
            (labelId) => labelId.toLowerCase() === "unread",
          ),
        )
      : response.messages;

    return {
      messages: filteredMessages || [],
      nextPageToken: response.nextPageToken,
    };
  }

  async searchMessages(options: {
    query: string;
    mailboxSearch?: ProviderMailboxSearch;
    maxResults?: number;
    pageToken?: string;
    fromEmail?: string;
    readState?: "read" | "unread";
    labelName?: string;
    folderId?: string;
    labelIds?: string[];
    includeSpamTrash?: boolean;
    folder?: "spam" | "trash";
  }): Promise<{ messages: ParsedMessage[]; nextPageToken?: string }> {
    const categoryName = await resolveOutlookCategoryName({
      emailProvider: this,
      categoryName: options.labelName,
    });
    const folderId =
      options.folderId ??
      (await outlookSpamTrashFolderId({
        client: this.client,
        logger: this.logger,
        folder: options.folder ?? spamTrashFolderFromLabels(options.labelIds),
      }));
    const mailbox = options.mailboxSearch?.mailbox;
    const wellKnownFolder = mailbox
      ? {
          inbox: "inbox",
          sent: "sentitems",
          drafts: "drafts",
          spam: "junkemail",
          trash: "deleteditems",
          all: undefined,
          archive: undefined,
          starred: undefined,
        }[mailbox]
      : undefined;
    const categoryNames = categoryName ? [categoryName] : [];

    const response = await queryBatchMessages(
      this.client,
      {
        searchQuery: options.query,
        maxResults: options.maxResults || 20,
        pageToken: options.pageToken,
        fromEmail: options.fromEmail,
        readState: options.readState,
        folderId: wellKnownFolder ?? folderId,
        categoryNames,
        mailboxSearch: options.mailboxSearch,
        // An explicit folder scope returns what is in it, so the Drafts folder is searchable.
        includeDrafts:
          options.mailboxSearch !== undefined || !!options.folderId,
      },
      this.logger,
    );

    return {
      messages: response.messages || [],
      nextPageToken: response.nextPageToken,
    };
  }

  async getMessagesWithAttachments(options: {
    maxResults?: number;
    pageToken?: string;
  }): Promise<{ messages: ParsedMessage[]; nextPageToken?: string }> {
    return queryMessagesWithAttachments(
      this.client,
      {
        maxResults: options.maxResults,
        pageToken: options.pageToken,
      },
      this.logger,
    );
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
    const filters: string[] = [
      `from/emailAddress/address eq '${escapeODataString(options.senderEmail)}'`,
    ];

    const dateFilters: string[] = [];
    if (options.before) {
      dateFilters.push(`receivedDateTime lt ${options.before.toISOString()}`);
    }
    if (options.after) {
      dateFilters.push(`receivedDateTime gt ${options.after.toISOString()}`);
    }

    return queryMessagesWithFilters(
      this.client,
      {
        filters,
        dateFilters,
        maxResults: options.maxResults,
        pageToken: options.pageToken,
      },
      this.logger,
    );
  }

  async getThreadsWithParticipant(options: {
    participantEmail: string;
    maxThreads?: number;
  }): Promise<EmailThread[]> {
    const { participantEmail, maxThreads = 5 } = options;
    const maxSearchResults = Math.min(20, Math.max(10, maxThreads * 4));

    // IMPORTANT:
    // Microsoft Graph does not reliably support filtering Messages by recipient collections
    // (e.g. `toRecipients/any(...)`) and will error with:
    // "The query filter contains one or more invalid nodes."
    //
    const sanitizedEmail = sanitizeKqlValue(participantEmail);
    const searchQuery = `participants:${sanitizedEmail}`;

    const { messages, nextPageToken } = await queryBatchMessages(
      this.client,
      {
        searchQuery,
        maxResults: maxSearchResults,
      },
      this.logger,
    );

    const participantLower = participantEmail.toLowerCase().trim();
    const relevant = filterMessagesForParticipant(messages, participantLower);

    // Extract unique conversationIds (thread IDs) from parsed messages
    const conversationIds = getUniqueThreadIds(relevant, maxThreads);

    this.logger.info("Outlook participant search completed", {
      rawMessageCount: messages.length,
      exactParticipantMessageCount: relevant.length,
      threadCount: conversationIds.length,
      hasMorePages: !!nextPageToken,
    });

    if (conversationIds.length === 0) {
      return [];
    }

    // Fetch full thread messages for each conversation
    const threads: EmailThread[] = [];
    for (const conversationId of conversationIds) {
      try {
        const messages = await this.getThreadMessages(conversationId);
        threads.push({
          id: conversationId,
          messages,
          snippet: messages.at(-1)?.snippet || "",
        });
      } catch (error) {
        this.logger.warn("Failed to fetch thread messages for conversationId", {
          conversationId,
          error,
          // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
          errorCode: (error as any)?.code,
          // biome-ignore lint/suspicious/noExplicitAny: existing loose external shape
          errorStatusCode: (error as any)?.statusCode,
        });
      }
    }

    return threads;
  }

  async getThreadsWithLabel(options: {
    labelId: string;
    maxResults?: number;
  }): Promise<EmailThread[]> {
    const { labelId, maxResults = 100 } = options;

    const category = await this.getLabelById(labelId);
    if (!category) {
      this.logger.warn("Category not found", { labelId });
      return [];
    }

    const categoryName = category.name;
    if (!categoryName) {
      this.logger.warn("Category has no name", { labelId });
      return [];
    }

    const escapedCategoryName = escapeODataString(categoryName);
    const filter = `categories/any(c:c eq '${escapedCategoryName}')`;

    const response = await this.client
      .getClient()
      .api("/me/messages")
      .filter(encodeODataFilter(filter))
      .select(MESSAGE_SELECT_FIELDS)
      .top(maxResults)
      .orderby("receivedDateTime DESC")
      .get();

    const messagesByThread = new Map<string, ParsedMessage[]>();

    for (const message of response.value || []) {
      if (!message.conversationId) continue;
      if (message.isDraft) continue;

      const parsed = convertMessage(message);
      const existing = messagesByThread.get(message.conversationId) || [];
      existing.push(parsed);
      messagesByThread.set(message.conversationId, existing);
    }

    return Array.from(messagesByThread.entries()).map(
      ([threadId, messages]) => ({
        id: threadId,
        messages: messages.sort(
          (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
        ),
        snippet: messages.at(-1)?.snippet || "",
      }),
    );
  }

  async getLatestMessageFromThreadSnapshot(
    threadSnapshot: Pick<EmailThread, "id" | "messages">,
  ): Promise<ParsedMessage | null> {
    return this.getLatestMessageInThread(threadSnapshot.id);
  }

  async getLatestMessageInThread(
    threadId: string,
  ): Promise<ParsedMessage | null> {
    // A whole conversation with bodies can be megabytes, and Graph sometimes
    // ends such 200 responses mid-body. Pick the latest message from metadata,
    // then fetch only that one in full.
    const messages = await listThreadMessages<Message & { id: string }>({
      client: this.client,
      threadId,
      select: MESSAGE_LIST_SELECT_FIELDS,
      logger: this.logger,
    });

    const parsedMessages: ParsedMessage[] = messages
      .filter((message: Message) => !message.isDraft)
      .map((message: Message) => convertMessage(message));
    if (parsedMessages.length === 0) return null;

    const latestMessage = getLatestNonDraftMessage({
      messages: parsedMessages,
      getTimestamp: getMessageTimestamp,
    });
    if (!latestMessage) return null;

    return this.getMessage(latestMessage.id);
  }

  async getDrafts(options?: { maxResults?: number }): Promise<ParsedMessage[]> {
    const response: { value: Message[] } = await this.client
      .getClient()
      .api("/me/mailFolders/drafts/messages")
      .select(MESSAGE_SELECT_FIELDS)
      .top(options?.maxResults || 50)
      .get();

    return response.value.map((msg) => convertMessage(msg));
  }

  async prepareMessageReads(): Promise<void> {
    // One after the other: the folder lookups already use three of Graph's
    // four requests per mailbox.
    await getFolderIds(this.client, this.logger, { includeDrafts: false });
    await getCategoryMap(this.client, this.logger);
  }

  async getMessagesBatch(messageIds: string[]): Promise<ParsedMessage[]> {
    if (messageIds.length === 0) return [];

    // Fill the folder and category caches once. Cold, each worker below would
    // start its own lookups on top of its message request.
    await Promise.all([
      getFolderIds(this.client, this.logger, { includeDrafts: false }),
      getCategoryMap(this.client, this.logger),
    ]);

    // Graph limits concurrent requests per mailbox to 4; a larger burst can
    // fail with ErrorAccessDenied rather than a retryable 429.
    // Like Gmail's batch, skip messages that no longer exist instead of
    // failing the whole batch on one stale ID.
    const messages = await mapWithConcurrency(
      messageIds,
      4,
      async (messageId) => {
        try {
          return await this.getMessage(messageId);
        } catch (error) {
          if (!isOutlookItemNotFoundError(error)) throw error;
          this.logger.warn("Skipping message missing from Outlook", {
            messageId,
          });
          return null;
        }
      },
    );
    return messages.filter((message) => message !== null);
  }

  async syncLocalMail(
    request: LocalMailSyncRequest,
    context: { emailAccountId: string },
  ): Promise<LocalMailSyncResponse> {
    if (!context.emailAccountId)
      throw new Error("Local mail account context is required");
    const base = {
      emailAccountId: context.emailAccountId,
      client: this.client,
      logger: this.logger,
    };
    if (request.phase === "folders")
      return {
        status: "ok",
        phase: request.phase,
        result: await getOutlookMailFoldersPage({ ...base, ...request }),
      };
    if (
      ![
        "capabilities",
        "folder-changes",
        "folder-backfill",
        "message-lookup",
      ].includes(request.phase)
    )
      return { status: "unsupported", strategy: this.localMailSyncStrategy };
    const folderIds = await resolveOutlookLocalMailFolderIds(base);
    switch (request.phase) {
      case "capabilities":
        return {
          status: "ok",
          phase: request.phase,
          result: {
            strategy: this.localMailSyncStrategy,
            excludedFolderIds: [
              folderIds.drafts!,
              folderIds.deleteditems!,
              folderIds.junkemail!,
            ],
            maxHydrationMessages: 1,
          },
        };
      case "folder-changes": {
        const result = await getOutlookMailFolderChangesPage({
          ...base,
          ...request,
          folderIds,
          priority: request.stream === "backfill" ? "backfill" : "current",
        });
        return result.resetRequired
          ? { status: "reset-required", phase: request.phase }
          : { status: "ok", phase: request.phase, result };
      }
      case "folder-backfill": {
        const result = await getOutlookMailBackfillPage({
          ...base,
          ...request,
          folderIds,
          after: new Date(request.after),
          before: new Date(request.before),
        });
        return result.resetRequired
          ? { status: "reset-required", phase: request.phase }
          : { status: "ok", phase: request.phase, result };
      }
      case "message-lookup":
        return {
          status: "ok",
          phase: request.phase,
          result: await getOutlookLocalMailMessage({
            ...base,
            ...request,
            folderIds,
            priority: request.stream === "backfill" ? "backfill" : "current",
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
    signal?: AbortSignal;
  }) {
    return getOutlookMailboxSyncPage({
      client: this.client,
      logger: this.logger,
      ...options,
    });
  }

  getAccessToken(): string {
    return this.client.getAccessToken();
  }

  async searchContacts(query: string) {
    // The Microsoft emulator has no people/contacts Graph endpoints.
    if (isMicrosoftEmulationEnabled()) return [];
    return searchContacts(this.client, query, this.logger);
  }

  async getContactPhotos() {
    // Graph serves contact photos as per-contact binaries, not URLs.
    return {};
  }

  async markReadThread(threadId: string, read: boolean): Promise<void> {
    await markReadThread({
      client: this.client,
      threadId,
      read,
      logger: this.logger,
    });
  }
  async checkIfReplySent(senderEmail: string): Promise<boolean> {
    try {
      // Graph has no Gmail-style "from:me to:" query, and recipient
      // collections can't be filtered with $filter, so search Sent Items by
      // participant and confirm the exact address on what comes back. The
      // search is fuzzy, so lookalike addresses can fill the first page.
      const participant = senderEmail.toLowerCase();
      let sent = false;
      const pagination = new GraphPagination();
      let pageToken: string | undefined;
      for (let page = 0; page < REPLY_SEARCH_MAX_PAGES && !sent; page++) {
        const response = await queryBatchMessages(
          this.client,
          {
            searchQuery: `participants:${sanitizeKqlValue(senderEmail)}`,
            folderId: "sentitems",
            maxResults: 10,
            pageToken,
          },
          this.logger,
        );
        sent =
          filterMessagesForParticipant(response.messages, participant).length >
          0;
        pageToken = pagination.next(response.nextPageToken);
        if (!pageToken) break;
      }
      this.logger.info("Checked for sent reply", { senderEmail, sent });
      return sent;
    } catch (error) {
      this.logger.warn("Error checking if reply was sent", {
        error,
        senderEmail,
      });
      return true; // Default to true on error (safer for TO_REPLY filtering)
    }
  }

  async countReceivedMessages(
    senderEmail: string,
    threshold: number,
  ): Promise<number> {
    try {
      this.logger.info("Checking received message count", {
        senderEmail,
        threshold,
      });

      // queryBatchMessages returns at most 20 messages a page, so page until
      // the threshold is reached.
      let count = 0;
      const pagination = new GraphPagination();
      let pageToken: string | undefined;
      do {
        const response = await queryBatchMessages(
          this.client,
          {
            fromEmail: senderEmail,
            maxResults: threshold - count,
            pageToken,
          },
          this.logger,
        );
        count += response.messages.length;
        pageToken = response.messages.length
          ? pagination.next(response.nextPageToken)
          : undefined;
      } while (pageToken && count < threshold);
      count = Math.min(count, threshold);

      this.logger.info("Received message count check result", {
        senderEmail,
        count,
      });
      return count;
    } catch (error) {
      this.logger.warn("Error counting received messages", {
        error,
        senderEmail,
      });
      return 0; // Default to 0 on error
    }
  }

  getAttachmentStream(
    messageId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ) {
    return getOutlookAttachmentStream(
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
    const attachment = await getOutlookAttachment(
      this.client,
      messageId,
      attachmentId,
    );

    // Outlook attachments return the data directly, not base64 encoded
    // We need to convert it to base64 for consistency with Gmail
    const data = attachment.contentBytes
      ? Buffer.from(attachment.contentBytes, "base64").toString("base64")
      : "";

    return {
      data,
      size: attachment.size || 0,
    };
  }

  async getThreadsWithQuery(options: {
    query?: ThreadsQuery;
    maxResults?: number;
    pageToken?: string;
    messageFormat?: "full" | "metadata";
    includeBccRecipients?: boolean;
    skipParticipantMessages?: boolean;
    filterThreadsBeforeHydration?: (
      candidates: Array<{ id: string; historyId?: string }>,
    ) => Promise<Set<string>>;
  }): Promise<{
    threads: EmailThread[];
    nextPageToken?: string;
  }> {
    const senderFilter = options.query?.fromEmail?.trim();
    const domainFilter = senderFilter?.startsWith("@") ? senderFilter : null;
    // Graph can't reliably filter on recipients, so pages are scanned here.
    const recipientFilter = options.query?.toEmail?.trim() || null;
    // Graph's $filter has no "contains" on subject or a Cc match, so both are
    // scanned here like the recipient filter.
    const ccFilter = options.query?.ccEmail?.trim() || null;
    const subjectFilter = options.query?.subject?.trim() || null;

    const {
      fromEmail,
      after,
      before,
      isUnread,
      type,
      folderId,
      inboxSection,
      labelId,
      labelIds,
      excludeLabelNames,
    } = options.query || {};

    const client = this.client.getClient();
    const hasExplicitLabelFilters = Boolean(labelId || labelIds?.length);
    const requiredLabelIds = getRequiredOutlookThreadLabelIds({
      labelId,
      labelIds,
      type,
    });
    const requiredLabelIdsForLocalFiltering = hasExplicitLabelFilters
      ? requiredLabelIds
      : undefined;
    const resolvedFolderIds = await getFolderIds(this.client, this.logger, {
      includeDrafts:
        requiredLabelIds?.some((id) => id.toUpperCase() === "DRAFT") ?? false,
    });
    const cachedCategoryMap = this.client.getCategoryMapCache() || undefined;
    const needsCategoryMapForFiltering = shouldFetchOutlookCategoryMap({
      excludeLabelNames,
      requiredLabelIds: requiredLabelIdsForLocalFiltering,
      folderIds: resolvedFolderIds,
    });
    let categoryMap = needsCategoryMapForFiltering
      ? await getCategoryMap(this.client, this.logger)
      : cachedCategoryMap;
    const { categoryMap: ensuredCategoryMap, unresolvedRequiredLabelIds } =
      await ensureOutlookRequiredCategoryMap({
        client: this.client,
        logger: this.logger,
        requiredLabelIds: requiredLabelIdsForLocalFiltering,
        folderIds: resolvedFolderIds,
        categoryMap,
      });
    categoryMap = ensuredCategoryMap;
    const effectiveRequiredLabelIdsForLocalFiltering =
      requiredLabelIdsForLocalFiltering?.filter(
        (labelId) => !unresolvedRequiredLabelIds.includes(labelId),
      );
    const excludedLabelIds = getExcludedOutlookThreadLabelIds(
      excludeLabelNames,
      categoryMap,
    );
    const requiresLocalLabelFiltering = Boolean(
      excludedLabelIds.size ||
        effectiveRequiredLabelIdsForLocalFiltering?.length,
    );
    // Graph has no "all mail" folder, so search the whole mailbox and drop
    // junk and deleted items here, matching Gmail's All Mail.
    const excludedFolderIds =
      type === "all" && !hasExplicitLabelFilters && !folderId && !inboxSection
        ? await getJunkAndDeletedFolderIds(
            this.client,
            resolvedFolderIds,
            this.logger,
          )
        : new Set<string>();
    const filtersPagesLocally = Boolean(
      domainFilter ||
        recipientFilter ||
        ccFilter ||
        subjectFilter ||
        excludedFolderIds.size,
    );
    const maxResults = options.maxResults || 50;

    const fetchThreadPage = async (pageToken?: string) => {
      const nextLink = resolveMicrosoftGraphNextLink(pageToken);
      if (nextLink) {
        return await client.api(nextLink).get();
      }

      // Determine endpoint and build filters based on query type
      let endpoint = "/me/messages";
      const filters: string[] = [];

      // Graph requires the orderby field's filters before all other fields.
      if (after) {
        filters.push(`receivedDateTime gt ${after.toISOString()}`);
      }

      if (before) {
        filters.push(`receivedDateTime lt ${before.toISOString()}`);
      }

      // Route to appropriate endpoint based on type
      // parentFolderId on messages is a GUID, not a well-known name — always resolve
      if (folderId) {
        endpoint = `/me/mailFolders/${encodeURIComponent(folderId)}/messages`;
      } else if (inboxSection && !hasExplicitLabelFilters) {
        endpoint = "/me/mailFolders/inbox/messages";
      } else if (type === "sent" && !hasExplicitLabelFilters) {
        endpoint = "/me/mailFolders/sentitems/messages";
      } else {
        if (labelId && !labelIds?.length) {
          const labelFilter = await resolveOutlookThreadQueryFilter({
            client: this.client,
            folderIds: resolvedFolderIds,
            labelId,
            logger: this.logger,
          });
          if (labelFilter) filters.push(labelFilter);
        } else if (!hasExplicitLabelFilters) {
          const defaultFolderFilter = getDefaultOutlookThreadFolderFilter({
            folderIds: resolvedFolderIds,
            type,
          });
          if (defaultFolderFilter) filters.push(defaultFolderFilter);
        }
      }

      if (fromEmail && !domainFilter) {
        const escapedEmail = escapeODataString(fromEmail);
        filters.push(`from/emailAddress/address eq '${escapedEmail}'`);
      }

      if (isUnread) {
        filters.push("isRead eq false");
      }

      // Outlook has no starred folder: a star is a flag on the message, so
      // this view spans every folder rather than scoping to one.
      if (type === "starred" && !hasExplicitLabelFilters) {
        filters.push("flag/flagStatus eq 'flagged'");
      }

      if (inboxSection && !folderId) {
        filters.push(`inferenceClassification eq '${inboxSection}'`);
      }

      const filter = filters.length > 0 ? filters.join(" and ") : undefined;

      const metadataSelectFields = options.includeBccRecipients
        ? `${MESSAGE_LIST_SELECT_FIELDS},bccRecipients`
        : MESSAGE_LIST_SELECT_FIELDS;

      let request = client
        .api(endpoint)
        .select(
          options.messageFormat === "metadata"
            ? metadataSelectFields
            : MESSAGE_SELECT_FIELDS,
        )
        .top(maxResults);

      if (filter) {
        request = request.filter(encodeODataFilter(filter));
      }

      if (!fromEmail || domainFilter) {
        request = request.orderby("receivedDateTime DESC");
      }

      return await request.get();
    };

    const localPageState = parseOutlookThreadPageToken(options.pageToken);
    let nextPageTokenToFetch = localPageState
      ? localPageState.pageToken
      : options.pageToken || undefined;
    const pagination = new GraphPagination(nextPageTokenToFetch);
    let nextPageToken: string | undefined;
    const collectedMessages: Message[] = [];
    const fetchedPages: Array<{ pageToken?: string }> = [];
    const threadFirstPageIndex = new Map<string, number>();

    do {
      const response = await fetchThreadPage(nextPageTokenToFetch);
      if (domainFilter) {
        response.value = response.value.filter((message: Message) =>
          matchesSenderFilter(
            message.from?.emailAddress?.address ?? "",
            domainFilter,
          ),
        );
      }
      if (recipientFilter) {
        response.value = response.value.filter((message: Message) =>
          [
            ...(message.toRecipients ?? []),
            ...(message.ccRecipients ?? []),
            ...(options.includeBccRecipients
              ? (message.bccRecipients ?? [])
              : []),
          ].some((recipient) =>
            matchesSenderFilter(
              recipient.emailAddress?.address ?? "",
              recipientFilter,
            ),
          ),
        );
      }
      if (ccFilter) {
        response.value = response.value.filter((message: Message) =>
          (message.ccRecipients ?? []).some((recipient) =>
            matchesSenderFilter(
              recipient.emailAddress?.address ?? "",
              ccFilter,
            ),
          ),
        );
      }
      if (subjectFilter) {
        response.value = response.value.filter((message: Message) =>
          matchesSubjectFilter(message.subject, subjectFilter),
        );
      }
      if (excludedFolderIds.size) {
        response.value = response.value.filter(
          (message: Message) =>
            !excludedFolderIds.has(message.parentFolderId ?? ""),
        );
      }
      const currentPageIndex = fetchedPages.length;
      fetchedPages.push({
        pageToken: nextPageTokenToFetch,
      });

      for (const message of response.value) {
        if (
          message.conversationId &&
          !threadFirstPageIndex.has(message.conversationId)
        ) {
          threadFirstPageIndex.set(message.conversationId, currentPageIndex);
        }
      }

      collectedMessages.push(...response.value);
      nextPageToken = pagination.next(response["@odata.nextLink"]);

      // Graph search caps results and cannot preserve OData filters. Scan
      // normal query pages instead, bounding sparse local scans per request.
      if (
        (!requiresLocalLabelFiltering && !filtersPagesLocally) ||
        !nextPageToken ||
        (filtersPagesLocally && fetchedPages.length >= 5)
      )
        break;

      const matchedThreads = buildOutlookThreadsFromMessages({
        messages: collectedMessages,
        fromEmail,
        folderIds: resolvedFolderIds,
        categoryMap,
        excludedLabelIds,
        requiredLabelIds: effectiveRequiredLabelIdsForLocalFiltering,
        logger: this.logger,
      });

      if (matchedThreads.length >= maxResults) break;

      nextPageTokenToFetch = nextPageToken;
    } while (nextPageTokenToFetch);

    let threads = buildOutlookThreadsFromMessages({
      messages: collectedMessages,
      fromEmail,
      folderIds: resolvedFolderIds,
      categoryMap,
      excludedLabelIds,
      requiredLabelIds: effectiveRequiredLabelIdsForLocalFiltering,
      logger: this.logger,
    });

    const skippedThreadIds = new Set(localPageState?.skipThreadIds);
    if (skippedThreadIds.size) {
      threads = threads.filter((thread) => {
        const firstPageIndex = threadFirstPageIndex.get(thread.id);
        return !(firstPageIndex === 0 && skippedThreadIds.has(thread.id));
      });
    }

    if (threads.length > maxResults && fetchedPages.length > 0) {
      const resumePageIndex =
        threadFirstPageIndex.get(threads[maxResults]!.id) ??
        fetchedPages.length - 1;
      const resumePage = fetchedPages[resumePageIndex];
      // Preserve earlier results only while resuming the same Graph page.
      if (resumePageIndex !== 0) skippedThreadIds.clear();
      for (const thread of threads.slice(0, maxResults)) {
        if (threadFirstPageIndex.get(thread.id) === resumePageIndex) {
          skippedThreadIds.add(thread.id);
        }
      }
      const skipThreadIds = [...skippedThreadIds];

      nextPageToken = skipThreadIds.length
        ? encodeOutlookThreadPageToken({
            pageToken: resumePage?.pageToken,
            skipThreadIds,
          })
        : resumePage?.pageToken;
    }

    threads = threads.slice(0, maxResults);

    if (
      options.messageFormat === "metadata" &&
      !options.skipParticipantMessages
    ) {
      threads = await addOutlookThreadParticipantMessages({
        client: this.client,
        threads,
        logger: this.logger,
      });
    }

    return {
      threads,
      nextPageToken,
    };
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
    const compiled = withOutlookSpamTrashFolder(
      compileOutlookThreadSearch(options.query),
      options.folder ?? spamTrashFolderFromLabels(options.labelIds),
    );
    if (isEmptyOutlookSearch(compiled)) return { threads: [] };

    const client = this.client.getClient();
    const [folderIds, categoryMap] = await Promise.all([
      getFolderIds(this.client, this.logger, { includeDrafts: true }),
      getCategoryMap(this.client, this.logger),
    ]);

    const folderId = await resolveOutlookSearchFolderId({
      compiled,
      folderIds,
      getFolders: () => this.getFolders(),
    });
    if ((compiled.folderKey || compiled.folderName) && !folderId) {
      return { threads: [] };
    }

    const apiPath = folderId
      ? `/me/mailFolders/${encodeURIComponent(folderId)}/messages`
      : "/me/messages";
    const selectFields =
      options.messageFormat === "metadata"
        ? MESSAGE_LIST_SELECT_FIELDS
        : MESSAGE_SELECT_FIELDS;

    const requiredLabelIds: string[] = [];
    if (compiled.search) {
      if (compiled.flagged) requiredLabelIds.push(OutlookLabel.STARRED);
      if (compiled.category) {
        requiredLabelIds.push(
          categoryMap.get(compiled.category) ?? compiled.category,
        );
      }
    }

    const maxResults = options.maxResults || 25;
    const needsLocalScopeFilter = requiredLabelIds.length > 0;
    const collectedMessages: Message[] = [];
    let nextPageTokenToFetch = options.pageToken;
    const pagination = new GraphPagination(nextPageTokenToFetch);
    let nextPageToken: string | undefined;

    do {
      const pageLink = resolveMicrosoftGraphNextLink(nextPageTokenToFetch);
      const response: { value: Message[]; "@odata.nextLink"?: string } =
        pageLink
          ? await client.api(pageLink).get()
          : await fetchOutlookSearchPage({
              client,
              apiPath,
              selectFields,
              compiled,
              maxResults,
            });

      collectedMessages.push(...response.value);
      nextPageToken = pagination.next(response["@odata.nextLink"]);

      if (!needsLocalScopeFilter || !nextPageToken) break;

      const matchedThreads = buildOutlookThreadsFromMessages({
        messages: collectedMessages,
        folderIds,
        categoryMap,
        excludedLabelIds: new Set(),
        requiredLabelIds,
        logger: this.logger,
      });
      if (matchedThreads.length >= maxResults) break;

      nextPageTokenToFetch = nextPageToken;
    } while (nextPageTokenToFetch);

    let threads = buildOutlookThreadsFromMessages({
      messages: collectedMessages,
      folderIds,
      categoryMap,
      excludedLabelIds: new Set(),
      requiredLabelIds: requiredLabelIds.length ? requiredLabelIds : undefined,
      logger: this.logger,
    }).slice(0, maxResults);

    if (options.messageFormat === "metadata") {
      threads = await addOutlookThreadParticipantMessages({
        client: this.client,
        threads,
        logger: this.logger,
      });
    }

    return { threads, nextPageToken };
  }

  async hasPreviousCommunicationsWithSenderOrDomain(options: {
    from: string;
    date: Date;
    messageId: string;
  }): Promise<boolean> {
    // Use shared logic: for public domains search by full email, for company domains search by domain
    const searchTerm = getSearchTermForSender(options.from);
    const isFullEmail = searchTerm.includes("@");

    const dateString = options.date.toISOString();

    // For domain matching, use $search instead of $filter since endsWith has limitations
    // For exact email matching, use $filter with eq (case-insensitive for email addresses)
    if (!isFullEmail) {
      // Domain-based search - use $search for both sent and received
      const escapedKqlDomain = searchTerm
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"');

      const [sentResponse, receivedResponse] = await Promise.all([
        this.client
          .getClient()
          .api("/me/messages")
          .search(encodeURIComponent(`"to:@${escapedKqlDomain}"`))
          .top(5)
          .select("id,sentDateTime")
          .get(),

        this.client
          .getClient()
          .api("/me/messages")
          .search(encodeURIComponent(`"from:@${escapedKqlDomain}"`))
          .top(5)
          .select("id,receivedDateTime")
          .get(),
      ]);

      // Filter by date since $search doesn't support date filtering well
      const validSentMessages = (sentResponse.value || []).filter(
        (msg: Message) => {
          if (!msg.sentDateTime) return false;
          return new Date(msg.sentDateTime) < options.date;
        },
      );

      const validReceivedMessages = (receivedResponse.value || []).filter(
        (msg: Message) => {
          if (!msg.receivedDateTime) return false;
          return new Date(msg.receivedDateTime) < options.date;
        },
      );

      const messages = [...validSentMessages, ...validReceivedMessages];
      return messages.some((message) => message.id !== options.messageId);
    }

    // Full email search - use $filter for received, $search for sent
    const escapedSearchTerm = escapeODataString(searchTerm);
    const receivedFilter = `from/emailAddress/address eq '${escapedSearchTerm}' and receivedDateTime lt ${dateString}`;

    // Use $search for sent messages as $filter on toRecipients is unreliable
    const escapedKqlSearchTerm = searchTerm
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"');
    const sentSearch = `"to:${escapedKqlSearchTerm}"`;

    const [sentResponse, receivedResponse] = await Promise.all([
      this.client
        .getClient()
        .api("/me/messages")
        .search(encodeURIComponent(sentSearch))
        .top(5) // Increase top to account for potential future messages we filter out
        .select("id,sentDateTime")
        .get(),

      this.client
        .getClient()
        .api("/me/messages")
        .filter(encodeODataFilter(receivedFilter))
        .top(2)
        .select("id")
        .get(),
    ]);

    // Filter sent messages by date since $search doesn't support date filtering well
    const validSentMessages = (sentResponse.value || []).filter(
      (msg: Message) => {
        if (!msg.sentDateTime) return false;
        return new Date(msg.sentDateTime) < options.date;
      },
    );

    const messages = [...validSentMessages, ...(receivedResponse.value || [])];

    return messages.some((message) => message.id !== options.messageId);
  }

  async getThreadsFromSenderWithSubject(
    sender: string,
    limit: number,
  ): Promise<Array<{ id: string; snippet: string; subject: string }>> {
    return getThreadsFromSenderWithSubject(
      this.client,
      sender,
      limit,
      this.logger,
    );
  }

  async watchEmails(): Promise<{
    expirationDate: Date;
    subscriptionId?: string;
  } | null> {
    const subscription = await watchOutlook(
      this.client.getClient(),
      this.logger,
    );

    if (subscription.expirationDateTime) {
      const expirationDate = new Date(subscription.expirationDateTime);
      return {
        expirationDate,
        subscriptionId: subscription.id,
      };
    }
    return null;
  }

  async unwatchEmails(subscriptionId?: string): Promise<void> {
    if (!subscriptionId) {
      this.logger.warn("No subscription ID provided for Outlook unwatch");
      return;
    }
    await unwatchOutlook(this.client.getClient(), subscriptionId, this.logger);
  }

  isReplyInThread(message: ParsedMessage): boolean {
    try {
      return atob(message.conversationIndex || "").length > 22;
    } catch (error) {
      this.logger.warn("Invalid conversationIndex base64", {
        conversationIndex: message.conversationIndex,
        error,
      });
      return false;
    }
  }

  // we map this internally beforehand so that this works as expected
  isSentMessage(message: ParsedMessage): boolean {
    return message.labelIds?.includes("SENT") || false;
  }

  async moveThreadToFolder(
    threadId: string,
    ownerEmail: string,
    folderId: string,
    options?: { requireMoved?: boolean },
  ): Promise<void> {
    await archiveThread({
      client: this.client,
      threadId,
      ownerEmail,
      actionSource: "automation",
      folderId,
      logger: this.logger,
      requireMoved: options?.requireMoved,
    });
  }

  async archiveMessage(messageId: string): Promise<void> {
    try {
      await this.client.getClient().api(`/me/messages/${messageId}/move`).post({
        destinationId: "archive",
      });

      this.logger.info("Message archived successfully", {
        messageId,
      });
    } catch (error) {
      this.logger.error("Failed to archive message", {
        messageId,
        error,
      });
      throw error;
    }
  }

  async archiveMessages(
    messageIds: string[],
    _labelId?: string,
  ): Promise<void> {
    await this.moveMessageSnapshots(messageIds, "archive");
  }

  async getSnoozeFolderIds() {
    const { archive, inbox } = await getFolderIds(this.client, this.logger, {
      includeDrafts: false,
    });
    return archive && inbox
      ? { archiveFolderId: archive, inboxFolderId: inbox }
      : null;
  }

  async unarchiveMessages(messageIds: string[]): Promise<void> {
    await this.moveMessageSnapshots(messageIds, "inbox");
  }

  async trashMessages(messageIds: string[]): Promise<void> {
    await this.moveMessageSnapshots(messageIds, "deleteditems");
  }

  async listInboxMessageRefs(
    options: InboxMessageRefsQuery & {
      pageToken?: string;
      maxResults?: number;
    },
  ): Promise<InboxMessageRefsPage> {
    const { pageToken, maxResults, ...query } = options;
    const nextLink = resolveMicrosoftGraphNextLink(pageToken);
    const response: {
      value?: Array<{ id?: string | null; conversationId?: string | null }>;
      "@odata.nextLink"?: string;
    } = await withMicrosoftGraphRetry(() => {
      if (nextLink) return this.client.getClient().api(nextLink).get();
      const { filter, search } = outlookInboxRefsRequest(query);
      let request = this.client
        .getClient()
        .api(outlookRefsPath(query))
        .select("id,conversationId")
        .top(
          Math.min(
            maxResults ?? MAX_MESSAGE_REFS_PAGE_SIZE,
            MAX_MESSAGE_REFS_PAGE_SIZE,
          ),
        );
      if (filter) request = request.filter(encodeODataFilter(filter));
      if (search) request = request.search(search);
      return request.get();
    }, this.logger);

    return {
      messages: (response.value ?? []).flatMap((message) =>
        message.id && message.conversationId
          ? [{ id: message.id, threadId: message.conversationId }]
          : [],
      ),
      nextPageToken: response["@odata.nextLink"],
    };
  }

  // Focused is Outlook's Important; Other keeps its name.
  async setMessagesImportance(
    messageIds: string[],
    important: boolean,
  ): Promise<void> {
    const inferenceClassification = important ? "focused" : "other";
    await mapWithConcurrency([...new Set(messageIds)], 4, async (messageId) => {
      try {
        await withMicrosoftGraphWriteRetry(
          () =>
            this.client
              .getClient()
              .api(`/me/messages/${messageId}`)
              .patch({ inferenceClassification }),
          this.logger,
        );
      } catch (error) {
        if (extractErrorInfo(error).status !== 404) throw error;
      }
    });
  }

  // Outlook keeps one Focused or Other override per sender address.
  async setSenderImportance({
    from,
    important,
  }: {
    from: string;
    important: boolean;
  }): Promise<void> {
    if (senderDomain(from))
      throw new Error(
        "Outlook sorts Focused and Other by sender address, so a whole domain can't be moved.",
      );
    const address = from.trim().toLowerCase();
    const classifyAs = important ? "focused" : "other";
    const overrides: {
      value?: Array<{
        id?: string;
        senderEmailAddress?: { address?: string | null } | null;
      }>;
    } = await withMicrosoftGraphRetry(
      () =>
        this.client
          .getClient()
          .api("/me/inferenceClassification/overrides")
          .get(),
      this.logger,
    );
    const existing = overrides.value?.find(
      (override) =>
        override.senderEmailAddress?.address?.toLowerCase() === address,
    );
    await withMicrosoftGraphWriteRetry(
      () =>
        existing?.id
          ? this.client
              .getClient()
              .api(`/me/inferenceClassification/overrides/${existing.id}`)
              .patch({ classifyAs })
          : this.client
              .getClient()
              .api("/me/inferenceClassification/overrides")
              .post({
                classifyAs,
                senderEmailAddress: { address },
              }),
      this.logger,
    );
  }

  async untrashMessages(messageIds: string[]): Promise<void> {
    await this.moveMessageSnapshots(messageIds, "inbox");
  }

  async markMessagesStarredState(
    messageIds: string[],
    starred: boolean,
  ): Promise<void> {
    await mapWithConcurrency([...new Set(messageIds)], 4, async (messageId) => {
      try {
        await markStarredMessage({
          client: this.client,
          messageId,
          starred,
          logger: this.logger,
        });
      } catch (error) {
        if (extractErrorInfo(error).status !== 404) throw error;
      }
    });
  }

  async markMessagesReadState(
    messageIds: string[],
    read: boolean,
  ): Promise<void> {
    await mapWithConcurrency([...new Set(messageIds)], 4, async (messageId) => {
      try {
        // Idempotent absolute write: safe to retry on conflicts and network errors.
        await withMicrosoftGraphRetry(
          () =>
            this.client
              .getClient()
              .api(`/me/messages/${messageId}`)
              .patch({ isRead: read }),
          this.logger,
        );
      } catch (error) {
        if (extractErrorInfo(error).status !== 404) throw error;
      }
    });
  }

  private async moveMessageSnapshots(
    messageIds: string[],
    destinationId: "archive" | "deleteditems" | "inbox",
  ) {
    for (const batch of chunk([...new Set(messageIds)], 4)) {
      const moves = await Promise.allSettled(
        batch.map(async (messageId) => {
          try {
            await withMicrosoftGraphWriteRetry(
              () =>
                this.client
                  .getClient()
                  .api(`/me/messages/${messageId}/move`)
                  .post({ destinationId }),
              this.logger,
            );
          } catch (error) {
            if (extractErrorInfo(error).status !== 404) throw error;
          }
        }),
      );
      // Let the caller release its mailbox lease only after the started moves settle.
      const failure = moves.find((move) => move.status === "rejected");
      if (failure) throw failure.reason;
    }
  }

  async bulkArchiveFromSenders(
    fromEmails: string[],
    ownerEmail: string,
    emailAccountId: string,
  ): Promise<number> {
    return moveMessagesForSenders({
      client: this.client,
      senders: fromEmails,
      destinationId: "archive",
      action: "archive",
      ownerEmail,
      emailAccountId,
      logger: this.logger,
    });
  }

  async bulkArchiveSenderOrThrow(
    fromEmail: string,
    ownerEmail: string,
    emailAccountId: string,
  ): Promise<number> {
    return moveMessagesForSenders({
      client: this.client,
      senders: [fromEmail],
      destinationId: "archive",
      action: "archive",
      ownerEmail,
      emailAccountId,
      logger: this.logger,
      continueOnError: false,
    });
  }

  async bulkTrashFromSenders(
    fromEmails: string[],
    ownerEmail: string,
    emailAccountId: string,
  ): Promise<void> {
    await moveMessagesForSenders({
      client: this.client,
      senders: fromEmails,
      destinationId: "deleteditems",
      action: "trash",
      ownerEmail,
      emailAccountId,
      logger: this.logger,
    });
  }

  async getOrCreateFolderIdByName(folderName: string): Promise<string> {
    return await getOrCreateOutlookFolderIdByName(
      this.client,
      folderName,
      this.logger,
    );
  }

  async renameFolder(folderId: string, name: string): Promise<void> {
    await renameOutlookFolder(this.client, folderId, name, this.logger);
  }

  async deleteFolder(folderId: string): Promise<void> {
    await deleteOutlookFolder(this.client, folderId, this.logger);
  }

  async getFolders() {
    const [folders, folderIds] = await Promise.all([
      getOutlookFolderTree(this.client, undefined, this.logger),
      getFolderIds(this.client, this.logger),
    ]);
    return addOutlookSystemFolderTypes(folders, folderIds);
  }

  async getForwardingAddresses(): Promise<string[]> {
    // Graph has no equivalent of Gmail's verified forwarding addresses list
    return [];
  }

  async getFolderCounts(): Promise<EmailFolderCount[]> {
    const folders = await this.getFolders();
    return flattenOutlookFolders(folders).map((folder) => ({
      id: folder.id,
      name: folder.displayName,
      total: folder.totalItemCount ?? 0,
      unread: folder.unreadItemCount ?? 0,
      systemType: folder.systemType,
    }));
  }

  // Graph can't list the aliases a mailbox may send from, and sending from one
  // depends on a tenant setting, so Outlook mail always uses the account address.
  async getSendAsAddresses(): Promise<SendAsAddress[]> {
    return [];
  }

  async getSignatures(): Promise<EmailSignature[]> {
    // Microsoft Graph API does not currently support fetching signatures via API
    // https://learn.microsoft.com/en-my/answers/questions/1093518/user-email-signature-management-via-graph-api
    // So we extract from recent sent emails instead

    try {
      const sentMessages = await this.getSentMessages(5);

      for (const message of sentMessages) {
        if (!message.textHtml) continue;

        const signature = extractSignatureFromHtml(message.textHtml);
        if (signature) {
          // Return the first signature we find
          return [
            {
              email: message.headers.from,
              signature,
              isDefault: true,
              displayName: message.headers.from,
            },
          ];
        }
      }

      this.logger.info("No signature found in recent sent emails");
      return [];
    } catch (error) {
      this.logger.error("Failed to extract signature from sent emails", {
        error,
      });
      return [];
    }
  }

  async getInboxStats(): Promise<{ total: number; unread: number }> {
    const folder = await withMicrosoftGraphRetry(
      () =>
        this.client
          .getClient()
          .api("/me/mailFolders/inbox")
          .select("totalItemCount,unreadItemCount")
          .get(),
      this.logger,
    );
    return {
      total: folder.totalItemCount ?? 0,
      unread: folder.unreadItemCount ?? 0,
    };
  }
}

// Maps OutlookLabel names (e.g. "INBOX") to WELL_KNOWN_FOLDERS keys used in getFolderIds()
const LABEL_TO_FOLDER_KEY: Record<string, string> = {
  INBOX: "inbox",
  SENT: "sentitems",
  DRAFT: "drafts",
  ARCHIVE: "archive",
  TRASH: "deleteditems",
  SPAM: "junkemail",
};

function resolveOutlookFolderId(
  labelId: string,
  folderIds: Record<string, string>,
): string | undefined {
  const folderKey = LABEL_TO_FOLDER_KEY[labelId.toUpperCase()];
  return folderKey ? folderIds[folderKey] : undefined;
}

function filterMessagesForParticipant(
  messages: ParsedMessage[],
  participantLower: string,
): ParsedMessage[] {
  return messages.filter((message) => {
    const headers = message.headers;

    const fromEmail = extractEmailAddress(headers.from || "").toLowerCase();
    if (fromEmail === participantLower) return true;

    const toAddresses = splitRecipientList(headers.to || "")
      .map((addr) => extractEmailAddress(addr).toLowerCase())
      .filter(Boolean);
    if (toAddresses.includes(participantLower)) return true;

    const ccAddresses = splitRecipientList(headers.cc || "")
      .map((addr) => extractEmailAddress(addr).toLowerCase())
      .filter(Boolean);
    if (ccAddresses.includes(participantLower)) return true;

    return false;
  });
}

function getUniqueThreadIds(
  messages: ParsedMessage[],
  maxThreads: number,
): string[] {
  return Array.from(
    new Set(messages.map((message) => message.threadId).filter(Boolean)),
  ).slice(0, maxThreads);
}

function getRequiredOutlookThreadLabelIds({
  labelId,
  labelIds,
  type,
}: Pick<ThreadsQuery, "labelId" | "labelIds" | "type">): string[] | undefined {
  if (labelIds?.length) return labelIds;
  if (labelId) return [labelId];

  switch (type) {
    case "all":
      return;
    case "archive":
      return ["ARCHIVE"];
    case "draft":
      return ["DRAFT"];
    case "sent":
      return ["SENT"];
    case "spam":
      return ["SPAM"];
    case "starred":
      return ["STARRED"];
    case "trash":
      return ["TRASH"];
    case "unread":
      return ["UNREAD"];
    case "inbox":
    case undefined:
    case null:
    case "undefined":
    case "null":
      return ["INBOX"];
    default:
      return [type];
  }
}

// Deleting a folder moves it under Deleted Items, so its mail keeps the
// subfolder's ID as parentFolderId.
async function getJunkAndDeletedFolderIds(
  client: OutlookClient,
  folderIds: Record<string, string>,
  logger: Logger,
) {
  const rootIds = [folderIds.deleteditems, folderIds.junkemail].filter(
    (id): id is string => Boolean(id),
  );
  const excludedIds = new Set(rootIds);
  await Promise.all(
    rootIds.map(async (rootId) => {
      try {
        const childFolders = await getOutlookChildFolders(
          client,
          rootId,
          logger,
        );
        for (const folder of flattenOutlookFolders(childFolders)) {
          excludedIds.add(folder.id);
        }
      } catch (error) {
        logger.warn("Failed to load junk or deleted subfolders", { error });
      }
    }),
  );
  return excludedIds;
}

function getDefaultOutlookThreadFolderFilter({
  folderIds,
  type,
}: {
  folderIds: Record<string, string>;
  type?: string | null;
}): string | undefined {
  switch (type) {
    case "all":
      return;
    case "archive":
      return folderIds.archive
        ? `parentFolderId eq '${escapeODataString(folderIds.archive)}'`
        : undefined;
    case "draft":
      return folderIds.drafts
        ? `parentFolderId eq '${escapeODataString(folderIds.drafts)}'`
        : undefined;
    case "spam":
      return folderIds.junkemail
        ? `parentFolderId eq '${escapeODataString(folderIds.junkemail)}'`
        : undefined;
    case "trash":
      return folderIds.deleteditems
        ? `parentFolderId eq '${escapeODataString(folderIds.deleteditems)}'`
        : undefined;
    case "unread":
    case "inbox":
    case undefined:
    case null:
    case "undefined":
    case "null":
      return folderIds.inbox
        ? `parentFolderId eq '${escapeODataString(folderIds.inbox)}'`
        : undefined;
    default:
      return;
  }
}

function getExcludedOutlookThreadLabelIds(
  excludeLabelNames: string[] | null | undefined,
  categoryMap?: Map<string, string>,
): Set<string> {
  const excludedLabels = new Set<string>();
  if (!excludeLabelNames?.length) return excludedLabels;

  const categoryEntries = Array.from(categoryMap?.entries() || []);

  for (const labelName of excludeLabelNames) {
    const trimmedLabelName = labelName.trim();
    if (!trimmedLabelName) continue;

    excludedLabels.add(trimmedLabelName);
    excludedLabels.add(trimmedLabelName.toUpperCase());

    for (const [categoryName, categoryId] of categoryEntries) {
      if (categoryName.toLowerCase() === trimmedLabelName.toLowerCase()) {
        excludedLabels.add(categoryId);
      }
    }
  }

  return excludedLabels;
}

function shouldFetchOutlookCategoryMap({
  excludeLabelNames,
  requiredLabelIds,
  folderIds,
}: {
  excludeLabelNames: string[] | null | undefined;
  requiredLabelIds: string[] | undefined;
  folderIds?: Record<string, string>;
}): boolean {
  if (excludeLabelNames?.length) return true;
  if (!requiredLabelIds?.length) return false;

  return requiredLabelIds.some(
    (labelId) => !isOutlookFolderBackedLabelId(labelId, folderIds),
  );
}

function doesOutlookThreadLabelRequireFolderIds(labelId: string): boolean {
  return (
    labelId === "INBOX" ||
    labelId === "SENT" ||
    labelId === "ARCHIVE" ||
    labelId === "TRASH" ||
    labelId === "SPAM"
  );
}

function isOutlookFolderBackedLabelId(
  labelId: string,
  folderIds?: Record<string, string>,
): boolean {
  if (doesOutlookThreadLabelRequireFolderIds(labelId)) return true;
  return folderIds ? Object.values(folderIds).includes(labelId) : false;
}

function messageHasAllThreadLabels(
  message: Pick<ParsedMessage, "labelIds">,
  requiredLabelIds: string[],
): boolean {
  if (!requiredLabelIds.length) return true;

  const messageLabelIds = new Set(message.labelIds || []);
  return requiredLabelIds.every((labelId) => messageLabelIds.has(labelId));
}

function messageHasAnyThreadLabel(
  message: Pick<ParsedMessage, "labelIds">,
  labelIds: Set<string>,
): boolean {
  if (!message.labelIds?.length || labelIds.size === 0) return false;
  return message.labelIds.some((labelId) => labelIds.has(labelId));
}

async function resolveOutlookThreadQueryFilter({
  client,
  folderIds,
  labelId,
  logger,
}: {
  client: OutlookClient;
  folderIds: Record<string, string>;
  labelId: string;
  logger: Logger;
}): Promise<string | undefined> {
  const resolvedFolderId = resolveOutlookFolderId(labelId, folderIds);
  if (resolvedFolderId) {
    return `parentFolderId eq '${escapeODataString(resolvedFolderId)}'`;
  }

  if (Object.values(folderIds).includes(labelId)) {
    return `parentFolderId eq '${escapeODataString(labelId)}'`;
  }

  try {
    const label = await getLabelById({ client, id: labelId });
    if (label.displayName) {
      return `categories/any(c:c eq '${escapeODataString(label.displayName)}')`;
    }
    logger.warn("Outlook label lookup returned no displayName", {
      labelId,
    });
    return;
  } catch (error) {
    logger.warn("Failed to resolve Outlook category filter", {
      labelId,
      error,
    });
    return;
  }
}

function buildOutlookThreadsFromMessages({
  messages,
  fromEmail,
  folderIds,
  categoryMap,
  excludedLabelIds,
  requiredLabelIds,
  logger,
}: {
  messages: Message[];
  fromEmail?: string | null;
  folderIds: Record<string, string>;
  categoryMap?: Map<string, string>;
  excludedLabelIds: Set<string>;
  requiredLabelIds?: string[];
  logger: Logger;
}): EmailThread[] {
  const sortedMessages = fromEmail
    ? [...messages].sort(
        (a, b) =>
          new Date(b.receivedDateTime || 0).getTime() -
          new Date(a.receivedDateTime || 0).getTime(),
      )
    : messages;

  const messagesByThread = new Map<string, Message[]>();

  for (const message of sortedMessages) {
    if (!message.conversationId) {
      logger.warn("Message missing conversationId", {
        messageId: message.id,
      });
      continue;
    }

    const threadMessages = messagesByThread.get(message.conversationId) || [];
    threadMessages.push(message);
    messagesByThread.set(message.conversationId, threadMessages);
  }

  return Array.from(messagesByThread.entries())
    .filter(([_threadId, threadMessages]) => threadMessages.length > 0)
    .map(([threadId, threadMessages]) => {
      const parsedMessages = threadMessages.map((message) =>
        convertMessage(message, folderIds, categoryMap, logger),
      );

      return {
        id: threadId,
        messages: parsedMessages,
        snippet: parsedMessages[0]?.snippet || "",
      };
    })
    .filter((thread) => {
      if (
        excludedLabelIds.size > 0 &&
        thread.messages.some((message) =>
          messageHasAnyThreadLabel(message, excludedLabelIds),
        )
      ) {
        return false;
      }

      if (!requiredLabelIds?.length) return true;

      return thread.messages.some((message) =>
        messageHasAllThreadLabels(message, requiredLabelIds),
      );
    });
}

async function addOutlookThreadParticipantMessages({
  client,
  threads,
  logger,
}: {
  client: OutlookClient;
  threads: EmailThread[];
  logger: Logger;
}): Promise<EmailThread[]> {
  try {
    const messagesByThreadId = await getThreadParticipantMessagesInBatches({
      client,
      threadIds: threads.map((thread) => thread.id),
      logger,
    });

    return threads.map((thread) => {
      const messages = messagesByThreadId.get(thread.id);
      if (!messages?.length) return thread;

      const participantMessages = [...messages]
        .sort(
          (left, right) =>
            new Date(left.receivedDateTime || 0).getTime() -
            new Date(right.receivedDateTime || 0).getTime(),
        )
        .map((message) => {
          const { from, to } = convertMessage(message).headers;
          return { headers: { from, to } };
        });

      return { ...thread, participantMessages };
    });
  } catch (error) {
    logger.warn("Failed to hydrate Outlook thread participants", {
      error,
      threadCount: threads.length,
    });
    return threads;
  }
}

async function ensureOutlookRequiredCategoryMap({
  client,
  logger,
  requiredLabelIds,
  folderIds,
  categoryMap,
}: {
  client: OutlookClient;
  logger: Logger;
  requiredLabelIds?: string[];
  folderIds: Record<string, string>;
  categoryMap?: Map<string, string>;
}): Promise<{
  categoryMap?: Map<string, string>;
  unresolvedRequiredLabelIds: string[];
}> {
  if (!requiredLabelIds?.length) {
    return {
      categoryMap,
      unresolvedRequiredLabelIds: [],
    };
  }

  const missingCategoryIds = requiredLabelIds.filter(
    (labelId) =>
      !isOutlookFolderBackedLabelId(labelId, folderIds) &&
      !Array.from(categoryMap?.values() || []).includes(labelId),
  );

  if (!missingCategoryIds.length) {
    return {
      categoryMap,
      unresolvedRequiredLabelIds: [],
    };
  }

  const resolvedCategoryMap = new Map(categoryMap?.entries() || []);
  const unresolvedRequiredLabelIds: string[] = [];

  for (const labelId of missingCategoryIds) {
    try {
      const label = await getLabelById({ client, id: labelId });
      if (label.displayName) {
        resolvedCategoryMap.set(label.displayName, labelId);
      } else {
        logger.warn("Outlook required category has no displayName", {
          labelId,
        });
        unresolvedRequiredLabelIds.push(labelId);
      }
    } catch (error) {
      logger.warn("Failed to resolve Outlook required category", {
        labelId,
        error,
      });
      unresolvedRequiredLabelIds.push(labelId);
    }
  }

  return {
    categoryMap:
      resolvedCategoryMap.size > 0 ? resolvedCategoryMap : categoryMap,
    unresolvedRequiredLabelIds,
  };
}

const OUTLOOK_THREAD_PAGE_TOKEN_PREFIX = "outlook-threads:";

type OutlookThreadPageToken = {
  pageToken?: string;
  skipThreadIds: string[];
};

function encodeOutlookThreadPageToken(token: OutlookThreadPageToken): string {
  return `${OUTLOOK_THREAD_PAGE_TOKEN_PREFIX}${Buffer.from(
    JSON.stringify(token),
  ).toString("base64url")}`;
}

function parseOutlookThreadPageToken(
  pageToken?: string,
): OutlookThreadPageToken | undefined {
  if (!pageToken?.startsWith(OUTLOOK_THREAD_PAGE_TOKEN_PREFIX)) {
    return;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(
        pageToken.slice(OUTLOOK_THREAD_PAGE_TOKEN_PREFIX.length),
        "base64url",
      ).toString("utf8"),
    ) as Partial<OutlookThreadPageToken>;

    return {
      pageToken: parsed.pageToken,
      skipThreadIds: Array.isArray(parsed.skipThreadIds)
        ? parsed.skipThreadIds.filter(
            (threadId): threadId is string => typeof threadId === "string",
          )
        : [],
    };
  } catch {
    return;
  }
}

// Graph needs one entry per recipient. Callers pass the same comma-separated
// string the Gmail RFC-822 path accepts, so split it rather than sending the
// whole list as a single malformed address.
function toGraphRecipients(to: string, logger: Logger) {
  const candidates = splitRecipientList(to);
  const parsed = candidates.map((candidate) => ({
    candidate,
    email: extractEmailAddress(candidate),
  }));
  const recipients = parsed
    .filter(({ email }) => email.length > 0)
    .map(({ email }) => ({ emailAddress: { address: email } }));

  if (candidates.length > 0 && recipients.length === 0) {
    throw new Error("No valid recipient email addresses");
  }

  // A malformed attendee is dropped rather than failing the whole draft: the
  // user reviews the draft before sending, so a missing recipient is
  // recoverable while a missing draft is not.
  const dropped = parsed.filter(({ email }) => email.length === 0);
  if (dropped.length > 0) {
    logger.warn("Dropped recipients without a parseable email address", {
      droppedCount: dropped.length,
    });
    logger.trace("Dropped malformed recipients", {
      dropped: dropped.map(({ candidate }) => candidate),
    });
  }

  return recipients;
}

function mapOutlookPresetColor(
  preset: string | null | undefined,
): EmailLabel["color"] {
  const backgroundColor =
    preset && OUTLOOK_COLOR_MAP[preset as keyof typeof OUTLOOK_COLOR_MAP];
  if (!backgroundColor) return;
  return { backgroundColor, textColor: null };
}

async function resolveOutlookSearchFolderId({
  compiled,
  folderIds,
  getFolders,
}: {
  compiled: CompiledOutlookSearch;
  folderIds: Record<string, string>;
  getFolders: () => ReturnType<OutlookProvider["getFolders"]>;
}): Promise<string | undefined> {
  if (compiled.folderKey) return folderIds[compiled.folderKey];
  if (!compiled.folderName) return;

  const folders = flattenOutlookFolders(await getFolders());
  const normalized = compiled.folderName.toLowerCase();
  const byPath = folders.find(
    (folder) => folder.path.toLowerCase() === normalized,
  );
  if (byPath) return byPath.id;

  const byName = folders.filter(
    (folder) => folder.displayName.toLowerCase() === normalized,
  );
  if (byName.length === 1) return byName[0].id;
}

async function fetchOutlookSearchPage({
  client,
  apiPath,
  selectFields,
  compiled,
  maxResults,
}: {
  client: ReturnType<OutlookClient["getClient"]>;
  apiPath: string;
  selectFields: string;
  compiled: CompiledOutlookSearch;
  maxResults?: number;
}): Promise<{ value: Message[]; "@odata.nextLink"?: string }> {
  // Graph forbids combining $search with $filter/$orderby and caps page size at 25.
  let request = client.api(apiPath).select(selectFields);
  if (compiled.search) {
    // The Graph SDK does not URL-encode $search, so a raw "#" or "&" would cut the query off.
    request = request.search(encodeURIComponent(compiled.search));
  } else {
    const filters: string[] = [];
    if (compiled.flagged) filters.push("flag/flagStatus eq 'flagged'");
    if (compiled.category) {
      filters.push(
        `categories/any(c:c eq '${escapeODataString(compiled.category)}')`,
      );
    }
    if (filters.length)
      request = request.filter(encodeODataFilter(filters.join(" and ")));
  }

  return request.top(Math.min(maxResults || 25, 25)).get();
}

function spamTrashFolderFromLabels(
  labelIds: string[] | undefined,
): "spam" | "trash" | undefined {
  if (labelIds?.includes("SPAM")) return "spam";
  if (labelIds?.includes("TRASH")) return "trash";
}

function withOutlookSpamTrashFolder(
  compiled: CompiledOutlookSearch,
  folder: "spam" | "trash" | undefined,
): CompiledOutlookSearch {
  if (!folder || compiled.folderKey || compiled.folderName) return compiled;
  return {
    ...compiled,
    folderKey: folder === "spam" ? "junkemail" : "deleteditems",
  };
}

async function outlookSpamTrashFolderId({
  client,
  logger,
  folder,
}: {
  client: OutlookClient;
  logger: Logger;
  folder?: "spam" | "trash";
}) {
  if (!folder) return;
  const folderIds = await getFolderIds(client, logger);
  return folder === "spam" ? folderIds.junkemail : folderIds.deleteditems;
}
