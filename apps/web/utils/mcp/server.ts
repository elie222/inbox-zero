import { assertCanUseDigestsIfNeeded } from "@/utils/premium/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { getStatsByPeriod } from "@/app/api/user/stats/by-period/controller";
import { getResponseTimeStats } from "@/utils/stats/response-time/controller";
import { toRuleWriteInput } from "@/app/api/v1/rules/request";
import { apiRuleSelect, serializeRule } from "@/app/api/v1/rules/serializers";
import { ruleRequestBodySchema } from "@/app/api/v1/rules/validation";
import { env } from "@/env";
import { BRAND_NAME } from "@/utils/branding";
import { createEmailProvider } from "@/utils/email/provider";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { createRule, deleteRule, updateRule } from "@/utils/rule/rule";
import {
  listMcpEmailAccounts,
  resolveMcpEmailAccount,
} from "@/utils/mcp/account-selection";
import { isMcpSendAvailable, type MCP_SCOPES } from "@/utils/mcp/config";
import { isMcpServerEnabledForUser } from "@/utils/mcp/access";
import {
  registerMailClient,
  getMailPermissions,
} from "@/utils/mcp/mail-client-ui";
import {
  createDraftForMcp,
  createDraftInputShape,
  createLabelForMcp,
  createLabelInputShape,
  deleteDraftForMcp,
  deleteDraftInputShape,
  getAttachmentForMcp,
  getAttachmentInputShape,
  listDraftsForMcp,
  listDraftsInputShape,
  listLabelsForMcp,
  listThreadsForMcp,
  listThreadsInputShape,
  mcpAccountSelectorShape,
  readThreadForMcp,
  readThreadInputShape,
  searchContactsForMcp,
  searchContactsInputShape,
  searchInboxForMcp,
  searchInboxInputShape,
  updateDraftForMcp,
  updateDraftInputShape,
  updateThreadsForMcp,
  updateThreadsInputShape,
} from "@/utils/mcp/email-tools";
import {
  cancelScheduledEmailForMcp,
  cancelScheduledEmailInputShape,
  commentOnThreadForMcp,
  commentOnThreadInputShape,
  listSendersForMcp,
  listSendersInputShape,
  listScheduledEmailsForMcp,
  listScheduledEmailsInputShape,
  listSnoozedThreadsForMcp,
  listThreadCommentsForMcp,
  listThreadCommentsInputShape,
  manageSenderForMcp,
  manageSenderInputShape,
  scheduleEmailForMcp,
  scheduleEmailInputShape,
  sendEmailForMcp,
  sendEmailInputShape,
  snoozeThreadsForMcp,
  snoozeThreadsInputShape,
  unsnoozeThreadsForMcp,
  unsnoozeThreadsInputShape,
} from "@/utils/mcp/workflow-tools";
import {
  accountSelector,
  mailboxDestructiveAnnotations,
  mailboxReadAnnotations,
  mailboxWriteAnnotations,
  type McpToolContext,
  type McpToolResultData,
  readOnlyAnnotations,
  settingsDestructiveAnnotations,
} from "@/utils/mcp/tools/context";
import {
  aiComposeToolsInstructions,
  registerAiComposeTools,
} from "@/utils/mcp/tools/ai-compose-tools";
import {
  assistantToolsInstructions,
  registerAssistantTools,
} from "@/utils/mcp/tools/assistant-tools";
import {
  blockToolsInstructions,
  registerBlockTools,
} from "@/utils/mcp/tools/block-tools";
import {
  composeToolsInstructions,
  registerComposeTools,
} from "@/utils/mcp/tools/compose-tools";
import {
  calendarToolsInstructions,
  registerCalendarTools,
} from "@/utils/mcp/tools/calendar-tools";
import {
  organizeToolsInstructions,
  registerOrganizeTools,
} from "@/utils/mcp/tools/organize-tools";
import {
  registerTriageTools,
  triageToolsInstructions,
} from "@/utils/mcp/tools/triage-tools";
import {
  muteToolsInstructions,
  registerMuteTools,
} from "@/utils/mcp/tools/mute-tools";
import { registerBulkTools } from "@/utils/mcp/tools/bulk-tools";
import { registerSplitsNotifyTools } from "@/utils/mcp/tools/splits-notify-tools";
import { registerReaderTools } from "@/utils/mcp/tools/reader-tools";
import { registerDisplayTools } from "@/utils/mcp/tools/display-tools";
import {
  registerSendingTools,
  sendingToolsInstructions,
} from "@/utils/mcp/tools/sending-tools";

import type { SnoozeModeName } from "@/utils/snooze/mode";

const logger = createScopedLogger("mcp-server");

export async function handleMcpServerRequest(
  request: Request,
  session: { userId: string; scopes: string[]; clientId?: string },
) {
  const userId = session.userId;
  if (!userId) {
    return new Response(null, { status: 401 });
  }

  if (!(await isMcpServerEnabledForUser(userId))) {
    return new Response(null, { status: 403 });
  }

  const toolLogger = logger.with({
    userId,
    ...(session.clientId ? { clientId: session.clientId } : {}),
  });

  const server = new McpServer(
    { name: `${BRAND_NAME} MCP`, version: "1.0.0" },
    {
      instructions: [
        env.MCP_MAILBOX_TOOLS_ENABLED
          ? "Use list_email_accounts when targeting a specific inbox. Browse and search mail with list_threads, search_inbox, and read_thread; organize with update_threads, labels, snooze, and sender tools; manage drafts without sending unless explicitly confirmed with send_email or schedule_email. These tools accept emailAccountId or emailAddress and default to the first linked account."
          : "Use list_email_accounts when targeting a specific inbox. Rule and stats tools accept emailAccountId or emailAddress and default to the first linked account.",
        ...(env.MCP_MAILBOX_TOOLS_ENABLED
          ? [
              triageToolsInstructions,
              muteToolsInstructions,
              composeToolsInstructions,
              blockToolsInstructions,
              aiComposeToolsInstructions,
              sendingToolsInstructions,
              calendarToolsInstructions,
            ]
          : []),
        organizeToolsInstructions,
        assistantToolsInstructions,
      ]
        .filter(Boolean)
        .join(" "),
    },
  );

  const runTool =
    (
      name: string,
      required: (typeof MCP_SCOPES)[number],
      handler: (args: Record<string, unknown>) => Promise<McpToolResultData>,
    ) =>
    async (args: Record<string, unknown>) => {
      try {
        assertMcpScope(session.scopes, required);
        const data = await handler(args);
        toolLogger.info("MCP tool call", {
          tool: name,
          ...emailAccountLogFields(data),
        });
        return createToolResult(data);
      } catch (error) {
        toolLogger.warn("MCP tool failed", {
          tool: name,
          error: error instanceof Error ? error.message : error,
        });
        throw error;
      }
    };

  server.registerTool(
    "list_email_accounts",
    {
      title: "List email accounts",
      description: "List the inbox accounts linked to the authenticated user.",
      annotations: { ...readOnlyAnnotations, title: "List email accounts" },
    },
    runTool("list_email_accounts", "mcp:read", async () => ({
      accounts: await listMcpEmailAccounts(userId),
      permissions: getMailPermissions(session.scopes),
    })),
  );

  if (env.MCP_MAILBOX_TOOLS_ENABLED) {
    server.registerTool(
      "search_inbox",
      {
        title: "Search inbox",
        description:
          "Search one inbox and return message metadata and snippets. Does not return full message bodies, send email, or change mail.",
        inputSchema: searchInboxInputShape,
        annotations: { ...mailboxReadAnnotations, title: "Search inbox" },
      },
      runTool("search_inbox", "mcp:read", async (args) =>
        searchInboxForMcp({
          userId,
          query: String(args.query),
          maxResults:
            typeof args.maxResults === "number" ? args.maxResults : undefined,
          pageToken:
            typeof args.pageToken === "string" ? args.pageToken : undefined,
          emailAccountId:
            typeof args.emailAccountId === "string"
              ? args.emailAccountId
              : undefined,
          emailAddress:
            typeof args.emailAddress === "string"
              ? args.emailAddress
              : undefined,
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "read_thread",
      {
        title: "Read thread",
        description:
          "Read messages from one inbox thread by thread ID. Returns plain-text bodies truncated per message.",
        inputSchema: readThreadInputShape,
        annotations: { ...mailboxReadAnnotations, title: "Read thread" },
      },
      runTool("read_thread", "mcp:read", async (args) =>
        readThreadForMcp({
          userId,
          threadId: String(args.threadId),
          maxMessages:
            typeof args.maxMessages === "number" ? args.maxMessages : undefined,
          emailAccountId:
            typeof args.emailAccountId === "string"
              ? args.emailAccountId
              : undefined,
          emailAddress:
            typeof args.emailAddress === "string"
              ? args.emailAddress
              : undefined,
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "create_draft",
      {
        title: "Create draft",
        description:
          "Create a mailbox draft with a recipient, subject, and body (optionally cc, bcc, and replyToMessageId to thread a reply). Saves the draft for review without sending email.",
        inputSchema: createDraftInputShape,
        annotations: { ...mailboxWriteAnnotations, title: "Create draft" },
      },
      runTool("create_draft", "mcp:write", async (args) =>
        createDraftForMcp({
          userId,
          to: String(args.to),
          cc: typeof args.cc === "string" ? args.cc : undefined,
          bcc: typeof args.bcc === "string" ? args.bcc : undefined,
          subject: String(args.subject),
          body: String(args.body),
          replyToMessageId:
            typeof args.replyToMessageId === "string"
              ? args.replyToMessageId
              : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "list_threads",
      {
        title: "List threads",
        description:
          "List paginated email threads in a system view (inbox, unread, starred, sent, draft, archive, all, spam, trash) or a provider label/folder from list_labels.",
        inputSchema: listThreadsInputShape,
        annotations: { ...mailboxReadAnnotations, title: "List threads" },
      },
      runTool("list_threads", "mcp:read", async (args) =>
        listThreadsForMcp({
          userId,
          folder:
            typeof args.folder === "string"
              ? (args.folder as Parameters<
                  typeof listThreadsForMcp
                >[0]["folder"])
              : undefined,
          labelId: typeof args.labelId === "string" ? args.labelId : undefined,
          folderId:
            typeof args.folderId === "string" ? args.folderId : undefined,
          maxResults:
            typeof args.maxResults === "number" ? args.maxResults : undefined,
          pageToken:
            typeof args.pageToken === "string" ? args.pageToken : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "update_threads",
      {
        title: "Update threads",
        description:
          "Batch-organize one or more email threads: archive, unarchive, mark_read, mark_unread, star, unstar, trash, untrash, spam, not_spam, and/or add or remove label IDs from list_labels.",
        inputSchema: updateThreadsInputShape,
        annotations: {
          ...mailboxWriteAnnotations,
          destructiveHint: true,
          title: "Update threads",
        },
      },
      runTool("update_threads", "mcp:write", async (args) =>
        updateThreadsForMcp({
          userId,
          threadIds: Array.isArray(args.threadIds)
            ? args.threadIds.map(String)
            : [],
          action:
            typeof args.action === "string"
              ? (args.action as Parameters<
                  typeof updateThreadsForMcp
                >[0]["action"])
              : undefined,
          addLabelIds: Array.isArray(args.addLabelIds)
            ? args.addLabelIds.map(String)
            : undefined,
          removeLabelIds: Array.isArray(args.removeLabelIds)
            ? args.removeLabelIds.map(String)
            : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "list_labels",
      {
        title: "List labels",
        description:
          "List provider labels/folders and folder counts for one inbox account.",
        inputSchema: mcpAccountSelectorShape,
        annotations: { ...mailboxReadAnnotations, title: "List labels" },
      },
      runTool("list_labels", "mcp:read", async (args) =>
        listLabelsForMcp({
          userId,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "create_label",
      {
        title: "Create label",
        description: "Create a new provider label or folder in one inbox.",
        inputSchema: createLabelInputShape,
        annotations: { ...mailboxWriteAnnotations, title: "Create label" },
      },
      runTool("create_label", "mcp:write", async (args) =>
        createLabelForMcp({
          userId,
          name: String(args.name),
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "list_drafts",
      {
        title: "List drafts",
        description: "List saved email drafts in one inbox account.",
        inputSchema: listDraftsInputShape,
        annotations: { ...mailboxReadAnnotations, title: "List drafts" },
      },
      runTool("list_drafts", "mcp:read", async (args) =>
        listDraftsForMcp({
          userId,
          maxResults:
            typeof args.maxResults === "number" ? args.maxResults : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "update_draft",
      {
        title: "Update draft",
        description:
          "Update an existing mailbox draft by draftId without sending it.",
        inputSchema: updateDraftInputShape,
        annotations: { ...mailboxWriteAnnotations, title: "Update draft" },
      },
      runTool("update_draft", "mcp:write", async (args) =>
        updateDraftForMcp({
          userId,
          draftId: String(args.draftId),
          to: typeof args.to === "string" ? args.to : undefined,
          cc: typeof args.cc === "string" ? args.cc : undefined,
          bcc: typeof args.bcc === "string" ? args.bcc : undefined,
          subject: typeof args.subject === "string" ? args.subject : undefined,
          body: typeof args.body === "string" ? args.body : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "delete_draft",
      {
        title: "Delete draft",
        description: "Permanently delete a saved mailbox draft by draftId.",
        inputSchema: deleteDraftInputShape,
        annotations: {
          ...mailboxDestructiveAnnotations,
          title: "Delete draft",
        },
      },
      runTool("delete_draft", "mcp:write", async (args) =>
        deleteDraftForMcp({
          userId,
          draftId: String(args.draftId),
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    if (env.NEXT_PUBLIC_CONTACTS_ENABLED) {
      server.registerTool(
        "search_contacts",
        {
          title: "Search contacts",
          description:
            "Search contacts by name or email address for one inbox.",
          inputSchema: searchContactsInputShape,
          annotations: { ...mailboxReadAnnotations, title: "Search contacts" },
        },
        runTool("search_contacts", "mcp:read", async (args) =>
          searchContactsForMcp({
            userId,
            query: String(args.query),
            ...accountSelector(args),
            logger: toolLogger,
          }),
        ),
      );
    }

    server.registerTool(
      "get_attachment",
      {
        title: "Get attachment",
        description:
          "Read the text of a PDF or plain-text email attachment (up to 5 MB). Get messageId and attachmentId from read_thread.",
        inputSchema: getAttachmentInputShape,
        annotations: { ...mailboxReadAnnotations, title: "Get attachment" },
      },
      runTool("get_attachment", "mcp:read", async (args) =>
        getAttachmentForMcp({
          userId,
          messageId: String(args.messageId),
          attachmentId: String(args.attachmentId),
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "list_snoozed_threads",
      {
        title: "List snoozed threads",
        description:
          "List currently snoozed threads, when they return (null for Someday) and their mode (regardless, if_no_reply or someday).",
        inputSchema: mcpAccountSelectorShape,
        annotations: { ...readOnlyAnnotations, title: "List snoozed threads" },
      },
      runTool("list_snoozed_threads", "mcp:read", async (args) =>
        listSnoozedThreadsForMcp({
          userId,
          ...accountSelector(args),
        }),
      ),
    );

    server.registerTool(
      "snooze_threads",
      {
        title: "Snooze threads",
        description:
          "Snooze one or more threads until a future ISO-8601 timestamp (archives them until they return). mode if_no_reply returns them only if nobody else replied first; mode someday parks them with no date.",
        inputSchema: snoozeThreadsInputShape,
        annotations: { ...mailboxWriteAnnotations, title: "Snooze threads" },
      },
      runTool("snooze_threads", "mcp:write", async (args) =>
        snoozeThreadsForMcp({
          userId,
          threadIds: Array.isArray(args.threadIds)
            ? args.threadIds.map(String)
            : [],
          snoozedUntil: args.snoozedUntil
            ? String(args.snoozedUntil)
            : undefined,
          mode: args.mode as SnoozeModeName | undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "unsnooze_threads",
      {
        title: "Unsnooze threads",
        description:
          "Cancel snooze and return snoozed threads to the inbox. Pass the reminder ids from list_snoozed_threads as snoozedThreadIds so a reminder set since is not removed. Threads in failedThreadIds still have their reminder, because another snooze change was running or the mailbox refused. To retry, read list_snoozed_threads again and pass the ids of the reminders you still mean to remove.",
        inputSchema: unsnoozeThreadsInputShape,
        annotations: { ...mailboxWriteAnnotations, title: "Unsnooze threads" },
      },
      runTool("unsnooze_threads", "mcp:write", async (args) =>
        unsnoozeThreadsForMcp({
          userId,
          threadIds: Array.isArray(args.threadIds)
            ? args.threadIds.map(String)
            : [],
          snoozedThreadIds: Array.isArray(args.snoozedThreadIds)
            ? args.snoozedThreadIds.map(String)
            : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "list_senders",
      {
        title: "List senders",
        description:
          "List senders by email volume with counts, read rates, unsubscribe links, and auto-archive status. Use to find senders to unsubscribe from, auto-archive, or bulk-archive.",
        inputSchema: listSendersInputShape,
        annotations: {
          ...mailboxReadAnnotations,
          title: "List senders",
        },
      },
      runTool("list_senders", "mcp:read", async (args) =>
        listSendersForMcp({
          userId,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          cursor: typeof args.cursor === "string" ? args.cursor : undefined,
          search: typeof args.search === "string" ? args.search : undefined,
          orderBy:
            typeof args.orderBy === "string"
              ? (args.orderBy as Parameters<
                  typeof listSendersForMcp
                >[0]["orderBy"])
              : undefined,
          orderDirection:
            args.orderDirection === "asc" || args.orderDirection === "desc"
              ? args.orderDirection
              : undefined,
          fromDate:
            typeof args.fromDate === "number" ? args.fromDate : undefined,
          toDate: typeof args.toDate === "number" ? args.toDate : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "manage_sender",
      {
        title: "Manage sender",
        description:
          "Unsubscribe from a sender, set up auto-archive, approve the sender, or bulk-archive existing inbox emails from that sender.",
        inputSchema: manageSenderInputShape,
        annotations: {
          ...mailboxDestructiveAnnotations,
          title: "Manage sender",
        },
      },
      runTool("manage_sender", "mcp:write", async (args) =>
        manageSenderForMcp({
          userId,
          senderEmail: String(args.senderEmail),
          action: String(args.action) as Parameters<
            typeof manageSenderForMcp
          >[0]["action"],
          unsubscribeLink:
            typeof args.unsubscribeLink === "string"
              ? args.unsubscribeLink
              : undefined,
          listUnsubscribeHeader:
            typeof args.listUnsubscribeHeader === "string"
              ? args.listUnsubscribeHeader
              : undefined,
          labelId: typeof args.labelId === "string" ? args.labelId : undefined,
          labelName:
            typeof args.labelName === "string" ? args.labelName : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "list_thread_comments",
      {
        title: "List thread comments",
        description:
          "List internal team comments on a shared conversation by conversationId or threadId.",
        inputSchema: listThreadCommentsInputShape,
        annotations: { ...readOnlyAnnotations, title: "List thread comments" },
      },
      runTool("list_thread_comments", "mcp:read", async (args) =>
        listThreadCommentsForMcp({
          userId,
          conversationId:
            typeof args.conversationId === "string"
              ? args.conversationId
              : undefined,
          threadId:
            typeof args.threadId === "string" ? args.threadId : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          beforeRevision:
            typeof args.beforeRevision === "number"
              ? args.beforeRevision
              : undefined,
          ...accountSelector(args),
        }),
      ),
    );

    server.registerTool(
      "comment_on_thread",
      {
        title: "Comment on thread",
        description:
          "Post an internal team comment on a shared conversation by conversationId or threadId.",
        inputSchema: commentOnThreadInputShape,
        annotations: {
          ...mailboxWriteAnnotations,
          title: "Comment on thread",
        },
      },
      runTool("comment_on_thread", "mcp:write", async (args) =>
        commentOnThreadForMcp({
          userId,
          conversationId:
            typeof args.conversationId === "string"
              ? args.conversationId
              : undefined,
          threadId:
            typeof args.threadId === "string" ? args.threadId : undefined,
          body: String(args.body),
          mentionedMemberIds: Array.isArray(args.mentionedMemberIds)
            ? args.mentionedMemberIds.map(String)
            : undefined,
          clientMutationId:
            typeof args.clientMutationId === "string"
              ? args.clientMutationId
              : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );
  }

  if (isMcpSendAvailable()) {
    server.registerTool(
      "list_scheduled_emails",
      {
        title: "List scheduled emails",
        description:
          "List upcoming scheduled emails for one inbox account (or filtered to a specific threadId).",
        inputSchema: listScheduledEmailsInputShape,
        annotations: { ...readOnlyAnnotations, title: "List scheduled emails" },
      },
      runTool("list_scheduled_emails", "mcp:read", async (args) =>
        listScheduledEmailsForMcp({
          userId,
          threadId:
            typeof args.threadId === "string" ? args.threadId : undefined,
          ...accountSelector(args),
        }),
      ),
    );
    server.registerTool(
      "send_email",
      {
        title: "Send email",
        description:
          "Send an email immediately using the connected account's mcp:send permission. Confirm recipients, subject, and body with the user before calling. Pass a mutationId and reuse it with the same content when retrying, so a retry does not send twice.",
        inputSchema: sendEmailInputShape,
        annotations: { ...mailboxDestructiveAnnotations, title: "Send email" },
      },
      runTool("send_email", "mcp:send", async (args) =>
        sendEmailForMcp({
          userId,
          to: String(args.to),
          cc: typeof args.cc === "string" ? args.cc : undefined,
          bcc: typeof args.bcc === "string" ? args.bcc : undefined,
          subject: String(args.subject),
          body: String(args.body),
          replyToMessageId:
            typeof args.replyToMessageId === "string"
              ? args.replyToMessageId
              : undefined,
          draftId: typeof args.draftId === "string" ? args.draftId : undefined,
          mutationId:
            typeof args.mutationId === "string" ? args.mutationId : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "schedule_email",
      {
        title: "Schedule email",
        description:
          "Schedule an email to be sent at a future ISO-8601 timestamp (with an optional follow-up reminder). For a reply, cancelIfReply calls the send off if a recipient writes first. Requires mcp:send permission. Confirm recipients, content, and send time with the user before calling.",
        inputSchema: scheduleEmailInputShape,
        annotations: {
          ...mailboxDestructiveAnnotations,
          title: "Schedule email",
        },
      },
      runTool("schedule_email", "mcp:send", async (args) =>
        scheduleEmailForMcp({
          userId,
          to: String(args.to),
          cc: typeof args.cc === "string" ? args.cc : undefined,
          bcc: typeof args.bcc === "string" ? args.bcc : undefined,
          subject: String(args.subject),
          body: String(args.body),
          sendAt: String(args.sendAt),
          remindAt:
            typeof args.remindAt === "string" ? args.remindAt : undefined,
          replyToMessageId:
            typeof args.replyToMessageId === "string"
              ? args.replyToMessageId
              : undefined,
          cancelIfReply: args.cancelIfReply === true,
          mutationId:
            typeof args.mutationId === "string" ? args.mutationId : undefined,
          ...accountSelector(args),
          logger: toolLogger,
        }),
      ),
    );

    server.registerTool(
      "cancel_scheduled_email",
      {
        title: "Cancel scheduled email",
        description:
          "Cancel a pending scheduled email by ID before it is sent. Requires mcp:send permission.",
        inputSchema: cancelScheduledEmailInputShape,
        annotations: {
          ...settingsDestructiveAnnotations,
          title: "Cancel scheduled email",
        },
      },
      runTool("cancel_scheduled_email", "mcp:send", async (args) =>
        cancelScheduledEmailForMcp({
          userId,
          id: String(args.id),
          ...accountSelector(args),
        }),
      ),
    );
  }

  server.registerTool(
    "list_rules",
    {
      title: "List rules",
      description: "List automation rules for one inbox account.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "List rules" },
    },
    runTool("list_rules", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const rules = await prisma.rule.findMany({
        where: { emailAccountId: emailAccount.id },
        select: apiRuleSelect,
        orderBy: { createdAt: "asc" },
      });

      return {
        emailAccount,
        rules: rules.map(serializeRule),
      };
    }),
  );

  server.registerTool(
    "get_rule",
    {
      title: "Get rule",
      description: "Get one automation rule by ID for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string(),
      },
      annotations: { ...readOnlyAnnotations, title: "Get rule" },
    },
    runTool("get_rule", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const rule = await prisma.rule.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: apiRuleSelect,
      });

      if (!rule) {
        throw new Error("Rule not found for the selected email account.");
      }

      return {
        emailAccount,
        rule: serializeRule(rule),
      };
    }),
  );

  server.registerTool(
    "create_rule",
    {
      title: "Create rule",
      description: "Create an automation rule for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        rule: ruleRequestBodySchema,
      },
      annotations: { ...mailboxDestructiveAnnotations, title: "Create rule" },
    },
    runTool("create_rule", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const ruleInput = toRuleWriteInput(
        ruleRequestBodySchema.parse(args.rule),
      );
      const scopedLogger = toolLogger.with({
        emailAccountId: emailAccount.id,
      });

      await assertCanUseDigestsIfNeeded(userId, ruleInput.actions);

      const createdRule = await createRule({
        result: {
          name: ruleInput.name,
          condition: ruleInput.condition,
          actions: ruleInput.actions,
        },
        emailAccountId: emailAccount.id,
        provider: emailAccount.provider,
        runOnThreads: ruleInput.runOnThreads,
        logger: scopedLogger,
      });

      const storedRule = await prisma.rule.findUnique({
        where: { id: createdRule.id },
        select: apiRuleSelect,
      });

      if (!storedRule) {
        throw new Error("Created rule could not be loaded.");
      }

      return {
        emailAccount,
        rule: serializeRule(storedRule),
      };
    }),
  );

  server.registerTool(
    "update_rule",
    {
      title: "Update rule",
      description: "Replace an automation rule for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string(),
        rule: ruleRequestBodySchema,
      },
      annotations: { ...mailboxDestructiveAnnotations, title: "Update rule" },
    },
    runTool("update_rule", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const existingRule = await prisma.rule.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: { id: true, actions: { select: { type: true } } },
      });

      if (!existingRule) {
        throw new Error("Rule not found for the selected email account.");
      }

      const ruleInput = toRuleWriteInput(
        ruleRequestBodySchema.parse(args.rule),
      );
      const scopedLogger = toolLogger.with({
        emailAccountId: emailAccount.id,
        ruleId: String(args.id),
      });

      await assertCanUseDigestsIfNeeded(
        userId,
        ruleInput.actions,
        existingRule.actions,
      );

      await updateRule({
        ruleId: String(args.id),
        result: {
          name: ruleInput.name,
          condition: ruleInput.condition,
          actions: ruleInput.actions,
        },
        emailAccountId: emailAccount.id,
        provider: emailAccount.provider,
        logger: scopedLogger,
        runOnThreads: ruleInput.runOnThreads,
      });

      const updatedRule = await prisma.rule.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: apiRuleSelect,
      });

      if (!updatedRule) {
        throw new Error("Updated rule could not be loaded.");
      }

      return {
        emailAccount,
        rule: serializeRule(updatedRule),
      };
    }),
  );

  server.registerTool(
    "delete_rule",
    {
      title: "Delete rule",
      description: "Delete an automation rule for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string(),
      },
      annotations: { ...settingsDestructiveAnnotations, title: "Delete rule" },
    },
    runTool("delete_rule", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const existingRule = await prisma.rule.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: { groupId: true },
      });

      if (!existingRule) {
        throw new Error("Rule not found for the selected email account.");
      }

      await deleteRule({
        emailAccountId: emailAccount.id,
        ruleId: String(args.id),
        groupId: existingRule.groupId,
      });

      return {
        deleted: true,
        emailAccount,
        id: String(args.id),
      };
    }),
  );

  server.registerTool(
    "get_stats_by_period",
    {
      title: "Get stats by period",
      description: "Get email statistics grouped by day, week, month, or year.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        period: z.enum(["day", "week", "month", "year"]).optional(),
        fromDate: z.number().int().optional(),
        toDate: z.number().int().optional(),
      },
      annotations: { ...readOnlyAnnotations, title: "Get stats by period" },
    },
    runTool("get_stats_by_period", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const result = await getStatsByPeriod({
        period:
          args.period === "day" ||
          args.period === "week" ||
          args.period === "month" ||
          args.period === "year"
            ? args.period
            : "week",
        fromDate: typeof args.fromDate === "number" ? args.fromDate : undefined,
        toDate: typeof args.toDate === "number" ? args.toDate : undefined,
        emailAccountId: emailAccount.id,
      });

      return {
        emailAccount,
        ...result,
      };
    }),
  );

  server.registerTool(
    "get_response_time_stats",
    {
      title: "Get response time stats",
      description: "Get response time analytics for one inbox account.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        fromDate: z.number().int().optional(),
        toDate: z.number().int().optional(),
      },
      annotations: { ...readOnlyAnnotations, title: "Get response time stats" },
    },
    runTool("get_response_time_stats", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const scopedLogger = toolLogger.with({
        emailAccountId: emailAccount.id,
      });
      const emailProvider = await createEmailProvider({
        emailAccountId: emailAccount.id,
        provider: emailAccount.provider,
        logger: scopedLogger,
      });
      const result = await getResponseTimeStats({
        fromDate: typeof args.fromDate === "number" ? args.fromDate : undefined,
        toDate: typeof args.toDate === "number" ? args.toDate : undefined,
        emailAccountId: emailAccount.id,
        emailProvider,
        logger: scopedLogger,
      });

      return {
        emailAccount,
        ...serializeResponseTimeStats(result),
      };
    }),
  );

  const toolContext: McpToolContext = {
    server,
    userId,
    scopes: session.scopes,
    logger: toolLogger,
    runTool,
  };
  if (env.MCP_MAILBOX_TOOLS_ENABLED) {
    registerTriageTools(toolContext);
    registerComposeTools(toolContext);
    registerMuteTools(toolContext);
    registerReaderTools(toolContext);
    registerSendingTools(toolContext);
    // Free times show calendar content and a new event emails its guests,
    // so, like list_upcoming_events and the invitation answer, they come
    // only with the mailbox tools the consent screen describes.
    registerCalendarTools(toolContext);
  }
  registerAiComposeTools(toolContext);
  registerOrganizeTools(toolContext);
  registerBlockTools(toolContext);
  registerAssistantTools(toolContext);
  registerBulkTools(toolContext);
  registerSplitsNotifyTools(toolContext);
  registerDisplayTools(toolContext);

  registerMailClient(server, session, toolLogger);

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);

  return transport.handleRequest(request);
}

function createToolResult(data: McpToolResultData) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function serializeResponseTimeStats(
  result: Awaited<ReturnType<typeof getResponseTimeStats>>,
) {
  return {
    ...result,
    trend: result.trend.map((entry) => ({
      ...entry,
      periodDate: entry.periodDate.toISOString(),
    })),
  };
}

function assertMcpScope(
  scopes: string[],
  required: (typeof MCP_SCOPES)[number],
) {
  if (!scopes.includes(required))
    throw new Error(`Missing required permission: ${required}`);
}

function emailAccountLogFields(data: McpToolResultData) {
  const emailAccount = data.emailAccount;
  if (
    !emailAccount ||
    typeof emailAccount !== "object" ||
    !("id" in emailAccount) ||
    typeof emailAccount.id !== "string"
  ) {
    return {};
  }
  return { emailAccountId: emailAccount.id };
}
