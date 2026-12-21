import { z } from "zod";
import { env } from "@/env";
import {
  ColdEmailStatus,
  ExecutedRuleStatus,
  GroupItemType,
  MailSplitFilterKind,
  ThreadTrackerType,
} from "@/generated/prisma/enums";
import {
  createMailSplitBody,
  updateMailSplitBody,
} from "@/utils/actions/mail-split.validation";
import {
  followUpReminderModeSchema,
  resolveAutoReminderSettings,
  type SaveFollowUpSettingsBody,
  saveFollowUpSettingsBody,
} from "@/utils/actions/follow-up-reminders.validation";
import { createKnowledgeBody } from "@/utils/actions/knowledge.validation";
import {
  runRulesForMessage,
  testRulesOnContent,
} from "@/utils/ai/choose-rule/run-rules-for-message";
import { updateCategoryForSender } from "@/utils/categorize/senders/categorize";
import { getUserCategories } from "@/utils/category.server";
import { getColdEmails } from "@/utils/cold-email/cold-email-senders";
import { markSenderNotCold } from "@/utils/cold-email/mark-not-cold";
import { createEmailProvider } from "@/utils/email/provider";
import { getColdEmailRule } from "@/utils/cold-email/cold-email-rule";
import { SafeError } from "@/utils/error";
import { addGroupItem, deleteGroupItem } from "@/utils/group/group-item";
import { createKnowledge, updateKnowledge } from "@/utils/knowledge/knowledge";
import type { Logger } from "@/utils/logger";
import { RULE_MANAGED_BY_ORGANIZATION_ERROR } from "@/utils/organizations/rules";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  assertMcpAiAccess,
  mailboxDestructiveAnnotations,
  mailboxWriteAnnotations,
  type McpToolContext,
  optionalString,
  readOnlyAnnotations,
  resolveMcpMailbox,
  settingsDestructiveAnnotations,
  settingsWriteAnnotations,
} from "@/utils/mcp/tools/context";
import prisma from "@/utils/prisma";
import {
  addSendersToMailSplit,
  createMailSplitOrThrow,
  deleteMailSplit,
  updateMailSplit,
} from "@/utils/split-inbox/splits.server";

// Organising tools: split inbox, sender categories, the cold email blocker,
// reply tracking, the knowledge base and rule activity. Tools
// that read or change mail in the mailbox register only when the mailbox
// tools are switched on; the rest change Inbox Zero's own settings. Testing
// rules on made-up text is gated too, since matching can read the mailbox's
// send-as addresses.

const RULE_HISTORY_MAX = 50;
const REPLY_TRACKER_MAX = 50;

const splitFilterShape = z.object({
  kind: z
    .enum([
      MailSplitFilterKind.FROM,
      MailSplitFilterKind.TO,
      MailSplitFilterKind.CC,
      MailSplitFilterKind.SUBJECT,
      MailSplitFilterKind.LABEL,
      MailSplitFilterKind.CATEGORY,
      MailSplitFilterKind.UNREAD,
      MailSplitFilterKind.STARRED,
      MailSplitFilterKind.OLDER_THAN,
    ])
    .describe(
      "FROM, TO (To or Cc) and CC (Cc only) take an address or @domain.com; SUBJECT text the subject contains, without quotes; LABEL a label name or ID from list_labels (an ID only, taken as given, when the server has the mailbox tools off); CATEGORY a Gmail category (CATEGORY_PERSONAL, CATEGORY_SOCIAL, CATEGORY_UPDATES, CATEGORY_FORUMS, CATEGORY_PROMOTIONS) or an Outlook inbox section (focused, other); OLDER_THAN one of 3d, 1w, 1m; UNREAD and STARRED take no value.",
    ),
  value: z.string().trim().min(1).max(320).optional(),
});
// At least one condition: a split without any is the plain inbox, which the
// app and delete_split never let anyone change or remove.
const splitFiltersShape = z
  .array(splitFilterShape)
  .min(1)
  .max(25)
  .describe(
    "Conditions, 1 to 25. Several FROM, TO, CC, SUBJECT or CATEGORY conditions need matchAll false.",
  );

const hideWhenEmptyShape = z
  .boolean()
  .optional()
  .describe(
    "true hides the tab while the split has no mail (Superhuman's Hide when empty). Left out keeps the current setting, off for a new split.",
  );

export const organizeToolsInstructions =
  "Split inbox, sender, cold email, reply tracking, knowledge base and rule activity tools work on Inbox Zero's own data for the selected mailbox.";

export function registerOrganizeTools({
  server,
  userId,
  scopes,
  logger,
  runTool,
}: McpToolContext) {
  const account = (args: Record<string, unknown>) =>
    resolveMcpEmailAccount({ userId, ...accountSelector(args) });

  server.registerTool(
    "list_splits",
    {
      title: "List splits",
      description:
        "List the split inbox tabs of one mailbox in display order, with each split's conditions and whether all or any must match.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "List splits" },
    },
    runTool("list_splits", "mcp:read", async (args) => {
      const emailAccount = await account(args);
      const splits = await prisma.mailSplit.findMany({
        where: { emailAccountId: emailAccount.id },
        orderBy: [{ order: "asc" }, { createdAt: "asc" }],
        select: {
          id: true,
          name: true,
          matchAll: true,
          bundleInInbox: true,
          hideFromAll: true,
          hideWhenEmpty: true,
          notify: true,
          filters: {
            orderBy: { order: "asc" },
            select: { kind: true, value: true },
          },
        },
      });
      return { emailAccount, splits };
    }),
  );

  server.registerTool(
    "create_split",
    {
      title: "Create split",
      description:
        "Create a split inbox tab that shows the mail matching its conditions, for example every mail from @stripe.com. Names are unique per mailbox.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        name: z.string().trim().min(1).max(60),
        filters: splitFiltersShape,
        matchAll: z
          .boolean()
          .optional()
          .describe("true (default): mail must match every condition."),
        hideWhenEmpty: hideWhenEmptyShape,
      },
      annotations: { ...settingsWriteAnnotations, title: "Create split" },
    },
    runTool("create_split", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const input = createMailSplitBody.parse({
        name: args.name,
        filters: await withLabelIds(
          emailAccount,
          splitFiltersShape.parse(args.filters),
          logger,
        ),
        matchAll: args.matchAll,
        hideWhenEmpty: args.hideWhenEmpty,
      });
      const split = await createMailSplitOrThrow({
        emailAccountId: emailAccount.id,
        ...input,
      });
      return { emailAccount, split: { id: split.id, name: split.name } };
    }),
  );

  server.registerTool(
    "update_split",
    {
      title: "Update split",
      description:
        "Rename a split, replace its conditions or change Hide when empty. Fields left out stay as they are; filters, when given, replace every condition. A split changed by someone else while this runs is left alone and reported, so read it again and retry. The split without conditions (the plain inbox) cannot be changed.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string().describe("Split ID from list_splits."),
        name: z.string().trim().min(1).max(60).optional(),
        filters: splitFiltersShape.optional(),
        matchAll: z.boolean().optional(),
        hideWhenEmpty: hideWhenEmptyShape,
      },
      annotations: { ...settingsWriteAnnotations, title: "Update split" },
    },
    runTool("update_split", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const existing = await prisma.mailSplit.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: {
          name: true,
          matchAll: true,
          filters: {
            orderBy: { order: "asc" },
            select: { kind: true, value: true },
          },
        },
      });
      // The split without conditions is the plain inbox (All); conditions
      // would turn it into a filtered tab. The split assistant refuses it too.
      if (!existing?.filters.length)
        throw new SafeError("Split not found or cannot be changed.");
      const input = updateMailSplitBody.parse({
        id: String(args.id),
        name: args.name ?? existing.name,
        filters:
          args.filters === undefined
            ? existing.filters
            : await withLabelIds(
                emailAccount,
                splitFiltersShape.parse(args.filters),
                logger,
              ),
        matchAll: args.matchAll ?? existing.matchAll,
        hideWhenEmpty: args.hideWhenEmpty,
      });
      // The values left out come from the read above; passing that read makes
      // the save fail rather than write them over a change made since.
      await updateMailSplit({
        emailAccountId: emailAccount.id,
        ...input,
        expected: existing,
      });
      return { emailAccount, updated: true, id: input.id };
    }),
  );

  server.registerTool(
    "delete_split",
    {
      title: "Delete split",
      description:
        "Delete a split inbox tab. Its mail stays where it is and shows in the main inbox again.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string().describe("Split ID from list_splits."),
      },
      annotations: {
        ...settingsDestructiveAnnotations,
        title: "Delete split",
      },
    },
    runTool("delete_split", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const { notificationsReset } = await deleteMailSplit({
        emailAccountId: emailAccount.id,
        id: String(args.id),
      });
      return {
        emailAccount,
        deleted: true,
        id: String(args.id),
        // Split notifications had no split left, so they moved to High priority.
        ...(notificationsReset
          ? { notificationModeChangedTo: "HIGH_PRIORITY" }
          : {}),
      };
    }),
  );

  server.registerTool(
    "add_senders_to_split",
    {
      title: "Add senders to split",
      description:
        "Add sender addresses to a split as FROM conditions, keeping its other conditions. Senders it already covers are skipped.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string().describe("Split ID from list_splits."),
        senders: z.array(z.string().trim().email()).min(1).max(500),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Add senders to split",
      },
    },
    runTool("add_senders_to_split", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const senders = z
        .array(z.string().trim().email())
        .min(1)
        .max(500)
        .parse(args.senders);
      const result = await addSendersToMailSplit({
        emailAccountId: emailAccount.id,
        id: String(args.id),
        senders,
      });
      return { emailAccount, ...result };
    }),
  );

  server.registerTool(
    "list_categories",
    {
      title: "List sender categories",
      description:
        "List the sender categories of one mailbox (for example Newsletter, Receipt). Give category to also list the senders filed under it.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        category: z
          .string()
          .optional()
          .describe("Category name or ID whose senders to list, at most 100."),
      },
      annotations: { ...readOnlyAnnotations, title: "List sender categories" },
    },
    runTool("list_categories", "mcp:read", async (args) => {
      const emailAccount = await account(args);
      const categories = await getUserCategories({
        emailAccountId: emailAccount.id,
      });
      const ref = optionalString(args.category);
      const selected = ref ? findCategory(categories, ref) : undefined;
      const senders = selected
        ? await prisma.newsletter.findMany({
            where: { emailAccountId: emailAccount.id, categoryId: selected.id },
            select: { email: true, name: true, status: true },
            orderBy: { email: "asc" },
            take: 100,
          })
        : undefined;
      return {
        emailAccount,
        categories: categories.map(({ id, name, description }) => ({
          id,
          name,
          description,
        })),
        ...(selected && { category: selected.name, senders }),
      };
    }),
  );

  server.registerTool(
    "set_sender_category",
    {
      title: "Set sender category",
      description:
        "File a sender under one of the mailbox's categories (list_categories), replacing its current category. Rules that match on a category then treat its mail that way.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        sender: z.string().trim().email(),
        category: z.string().describe("Category name or ID."),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Set sender category",
      },
    },
    runTool("set_sender_category", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const categories = await getUserCategories({
        emailAccountId: emailAccount.id,
      });
      const category = findCategory(categories, String(args.category));
      await updateCategoryForSender({
        emailAccountId: emailAccount.id,
        sender: String(args.sender),
        categoryId: category.id,
      });
      return {
        emailAccount,
        sender: String(args.sender),
        category: category.name,
      };
    }),
  );

  server.registerTool(
    "list_cold_emails",
    {
      title: "List cold emails",
      description:
        "List senders the cold email blocker flagged as unsolicited outreach (status blocked), or the ones marked not cold (status not_cold), newest first, 50 per page. Also returns the blocker's rule; change it with update_rule.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        status: z.enum(["blocked", "not_cold"]).optional(),
        page: z.number().int().min(1).optional(),
      },
      annotations: { ...readOnlyAnnotations, title: "List cold emails" },
    },
    runTool("list_cold_emails", "mcp:read", async (args) => {
      const emailAccount = await account(args);
      const status = args.status === "not_cold" ? "not_cold" : "blocked";
      const [rule, { coldEmails, totalPages }] = await Promise.all([
        getColdEmailRule(emailAccount.id),
        getColdEmails(
          {
            emailAccountId: emailAccount.id,
            status:
              status === "not_cold"
                ? ColdEmailStatus.USER_REJECTED_COLD
                : ColdEmailStatus.AI_LABELED_COLD,
          },
          typeof args.page === "number" ? args.page : 1,
        ),
      ]);
      return {
        emailAccount,
        blocker: rule
          ? {
              ruleId: rule.id,
              enabled: Boolean(rule.enabled),
              instructions: rule.instructions,
              actions: rule.actions.map((action) => action.type),
            }
          : null,
        // Rows carry the status values this tool takes, not the stored ones.
        coldEmails: coldEmails.map((coldEmail) => ({ ...coldEmail, status })),
        totalPages,
      };
    }),
  );

  server.registerTool(
    "list_follow_ups",
    {
      title: "List reply tracker",
      description:
        "List open threads from reply tracking, newest first: awaiting (you wrote and wait for their reply), needs_reply (they wrote and wait for yours) or needs_action. Read a thread with read_thread.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        type: z.enum(["awaiting", "needs_reply", "needs_action"]),
        limit: z.number().int().min(1).max(REPLY_TRACKER_MAX).optional(),
      },
      annotations: { ...readOnlyAnnotations, title: "List reply tracker" },
    },
    runTool("list_follow_ups", "mcp:read", async (args) => {
      const emailAccount = await account(args);
      const type = {
        awaiting: ThreadTrackerType.AWAITING,
        needs_reply: ThreadTrackerType.NEEDS_REPLY,
        needs_action: ThreadTrackerType.NEEDS_ACTION,
      }[String(args.type) as "awaiting" | "needs_reply" | "needs_action"];
      if (!type) throw new SafeError("Unknown type");
      const threads = await prisma.threadTracker.findMany({
        where: { emailAccountId: emailAccount.id, type, resolved: false },
        orderBy: { sentAt: "desc" },
        take: typeof args.limit === "number" ? args.limit : 20,
        select: {
          threadId: true,
          messageId: true,
          sentAt: true,
          followUpAppliedAt: true,
          followUpDraftId: true,
        },
      });
      return { emailAccount, type: args.type, threads };
    }),
  );

  server.registerTool(
    "get_follow_up_settings",
    {
      title: "Get follow-up settings",
      description:
        "Read the follow-up reminder settings: after how many days a thread awaiting a reply or needing yours is flagged (null means off), whether a follow-up draft is written automatically, and followUpReminderMode, Superhuman's Auto Reminders: OFF only labels, AI returns conversations the AI judged to be awaiting a reply to the inbox, EXTERNAL returns every sent conversation with a recipient outside your domain. Returned conversations come back unread with the Follow-up label after followUpAwaitingReplyDays weekdays without a reply.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "Get follow-up settings" },
    },
    runTool("get_follow_up_settings", "mcp:read", async (args) => {
      const emailAccount = await account(args);
      return { emailAccount, ...(await followUpSettings(emailAccount.id)) };
    }),
  );

  server.registerTool(
    "update_follow_up_settings",
    {
      title: "Update follow-up settings",
      description:
        "Change the follow-up reminder settings. Days may be fractional, up to 90; null switches that reminder off (followUpAwaitingReplyDays null with no mode also turns Auto Reminders off). followUpReminderMode sets Auto Reminders (OFF, AI or EXTERNAL); turning it on from OFF with no awaiting-reply days sets them to 3, and asking for it with followUpAwaitingReplyDays null while it is already on is refused. Fields left out stay as they are.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        followUpAwaitingReplyDays: z
          .number()
          .min(0.0001)
          .max(90)
          .nullable()
          .optional(),
        followUpNeedsReplyDays: z
          .number()
          .min(0.0001)
          .max(90)
          .nullable()
          .optional(),
        followUpAutoDraftEnabled: z.boolean().optional(),
        followUpReminderMode: followUpReminderModeSchema
          .optional()
          .describe(
            "Auto Reminders: OFF (label only), AI (AI-judged awaiting replies return to the inbox) or EXTERNAL (every sent conversation with an outside recipient returns). Weekdays only.",
          ),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Update follow-up settings",
      },
    },
    runTool("update_follow_up_settings", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      // Each field is checked on its own and only the fields given are
      // written, so a concurrent change to another field is never undone.
      const { followUpReminderMode: requestedMode, ...fields } =
        saveFollowUpSettingsBody.partial().parse({
          followUpAwaitingReplyDays: args.followUpAwaitingReplyDays,
          followUpNeedsReplyDays: args.followUpNeedsReplyDays,
          followUpAutoDraftEnabled: env.NEXT_PUBLIC_AUTO_DRAFT_DISABLED
            ? undefined
            : args.followUpAutoDraftEnabled,
          followUpReminderMode: args.followUpReminderMode ?? undefined,
        });
      const data = {
        ...Object.fromEntries(
          Object.entries(fields).filter(([, value]) => value !== undefined),
        ),
        ...(await autoReminderChanges({
          emailAccountId: emailAccount.id,
          days: fields.followUpAwaitingReplyDays,
          requestedMode,
        })),
      };
      if (Object.keys(data).length)
        await prisma.emailAccount.update({
          where: { id: emailAccount.id },
          data,
        });
      return { emailAccount, ...(await followUpSettings(emailAccount.id)) };
    }),
  );

  server.registerTool(
    "list_knowledge",
    {
      title: "List knowledge base",
      description:
        "List the knowledge base entries the AI reads when it writes reply drafts (facts, prices, policies), with their full text.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "List knowledge base" },
    },
    runTool("list_knowledge", "mcp:read", async (args) => {
      const emailAccount = await account(args);
      const entries = await prisma.knowledge.findMany({
        where: { emailAccountId: emailAccount.id },
        orderBy: { updatedAt: "desc" },
        select: { id: true, title: true, content: true, updatedAt: true },
      });
      return { emailAccount, entries };
    }),
  );

  server.registerTool(
    "create_knowledge",
    {
      title: "Create knowledge entry",
      description:
        "Add a knowledge base entry for reply drafts. Titles are unique per mailbox. Free plans allow one short entry.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        title: z.string().trim().min(1),
        content: z.string(),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Create knowledge entry",
      },
    },
    runTool("create_knowledge", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const input = createKnowledgeBody.parse(args);
      const entry = await createKnowledge({
        emailAccountId: emailAccount.id,
        userId,
        ...input,
      });
      return { emailAccount, entry: { id: entry.id, title: entry.title } };
    }),
  );

  server.registerTool(
    "update_knowledge",
    {
      title: "Update knowledge entry",
      description:
        "Change a knowledge base entry's title or text. Fields left out stay as they are.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string().describe("Entry ID from list_knowledge."),
        title: z.string().trim().min(1).optional(),
        content: z.string().optional(),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Update knowledge entry",
      },
    },
    runTool("update_knowledge", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const existing = await prisma.knowledge.findFirst({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
        select: { id: true },
      });
      if (!existing) throw new SafeError("Knowledge entry not found");
      // Only the fields given are written, so an edit made to the other one
      // meanwhile is kept.
      const entry = await updateKnowledge({
        emailAccountId: emailAccount.id,
        userId,
        id: existing.id,
        title: optionalString(args.title),
        content: optionalString(args.content),
      });
      return { emailAccount, entry: { id: entry.id, title: entry.title } };
    }),
  );

  server.registerTool(
    "delete_knowledge",
    {
      title: "Delete knowledge entry",
      description: "Delete a knowledge base entry. It cannot be restored.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string().describe("Entry ID from list_knowledge."),
      },
      annotations: {
        ...settingsDestructiveAnnotations,
        title: "Delete knowledge entry",
      },
    },
    runTool("delete_knowledge", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const { count } = await prisma.knowledge.deleteMany({
        where: { id: String(args.id), emailAccountId: emailAccount.id },
      });
      if (!count) throw new SafeError("Knowledge entry not found");
      return { emailAccount, deleted: true, id: String(args.id) };
    }),
  );

  server.registerTool(
    "list_rule_history",
    {
      title: "List rule history",
      description:
        "List what the automation rules did, newest first: the thread and message, the rule that matched (none when skipped), its actions, status and the AI's reason. Filter by rule, thread or status.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        ruleId: z.string().optional(),
        threadId: z.string().optional(),
        status: z
          .enum(["applied", "skipped", "error", "pending"])
          .optional()
          .describe("Leave out for every status."),
        limit: z.number().int().min(1).max(RULE_HISTORY_MAX).optional(),
        cursor: z
          .string()
          .optional()
          .describe("nextCursor from the previous page, for the next one."),
      },
      annotations: { ...readOnlyAnnotations, title: "List rule history" },
    },
    runTool("list_rule_history", "mcp:read", async (args) => {
      const emailAccount = await account(args);
      const status = args.status
        ? {
            applied: ExecutedRuleStatus.APPLIED,
            skipped: ExecutedRuleStatus.SKIPPED,
            error: ExecutedRuleStatus.ERROR,
            pending: ExecutedRuleStatus.PENDING,
          }[String(args.status) as "applied" | "skipped" | "error" | "pending"]
        : undefined;
      const cursor = parseHistoryCursor(optionalString(args.cursor));
      const limit = typeof args.limit === "number" ? args.limit : 20;
      const entries = await prisma.executedRule.findMany({
        where: {
          emailAccountId: emailAccount.id,
          ...(optionalString(args.ruleId) && { ruleId: String(args.ruleId) }),
          ...(optionalString(args.threadId) && {
            threadId: String(args.threadId),
          }),
          ...(status && { status }),
          // Entries of one batch share createdAt, so the id breaks the tie.
          ...(cursor && {
            OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ],
          }),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit,
        select: {
          id: true,
          threadId: true,
          messageId: true,
          status: true,
          automated: true,
          reason: true,
          createdAt: true,
          rule: { select: { id: true, name: true } },
          actionItems: {
            select: {
              type: true,
              label: true,
              folderName: true,
              to: true,
              executionStatus: true,
            },
          },
        },
      });
      const last = entries.at(-1);
      return {
        emailAccount,
        entries,
        nextCursor:
          last && entries.length === limit
            ? `${last.createdAt.toISOString()}_${last.id}`
            : null,
      };
    }),
  );

  server.registerTool(
    "list_learned_patterns",
    {
      title: "List learned patterns",
      description:
        "List a rule's learned patterns: senders or subjects that always match it, or never do (exclude). Inbox Zero learns them from corrections; they apply before the AI is asked.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        ruleId: z.string().describe("Rule ID from list_rules."),
      },
      annotations: { ...readOnlyAnnotations, title: "List learned patterns" },
    },
    runTool("list_learned_patterns", "mcp:read", async (args) => {
      const emailAccount = await account(args);
      const rule = await findRule(emailAccount.id, String(args.ruleId));
      const patterns = rule.groupId
        ? await prisma.groupItem.findMany({
            where: { groupId: rule.groupId },
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              type: true,
              value: true,
              exclude: true,
              source: true,
              reason: true,
            },
          })
        : [];
      return { emailAccount, rule: { id: rule.id, name: rule.name }, patterns };
    }),
  );

  server.registerTool(
    "add_learned_pattern",
    {
      title: "Add learned pattern",
      description:
        "Teach a rule that mail from a sender (FROM: address or @domain) or with a subject phrase (SUBJECT) always matches it, or with exclude never matches it. Rules managed by an organization are refused.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        ruleId: z.string().describe("Rule ID from list_rules."),
        type: z.enum([GroupItemType.FROM, GroupItemType.SUBJECT]),
        value: z.string().trim().min(1),
        exclude: z.boolean().optional(),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Add learned pattern",
      },
    },
    runTool("add_learned_pattern", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const rule = await findRule(emailAccount.id, String(args.ruleId));
      // The organization decides what its rules match, as in the assistant.
      if (rule.organizationRuleId)
        throw new SafeError(RULE_MANAGED_BY_ORGANIZATION_ERROR);
      const groupId =
        rule.groupId ??
        (
          await prisma.group.create({
            data: {
              name: rule.name,
              emailAccountId: emailAccount.id,
              rule: { connect: { id: rule.id } },
            },
            select: { id: true },
          })
        ).id;
      const type =
        args.type === GroupItemType.SUBJECT
          ? GroupItemType.SUBJECT
          : GroupItemType.FROM;
      await addGroupItem({
        groupId,
        type,
        value: String(args.value),
        exclude: args.exclude === true,
      });
      return {
        emailAccount,
        rule: { id: rule.id, name: rule.name },
        added: {
          type,
          value: String(args.value),
          exclude: args.exclude === true,
        },
      };
    }),
  );

  server.registerTool(
    "remove_learned_pattern",
    {
      title: "Remove learned pattern",
      description:
        "Remove one learned pattern by its ID from list_learned_patterns. Patterns of rules managed by an organization are refused.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string(),
      },
      annotations: {
        ...settingsDestructiveAnnotations,
        title: "Remove learned pattern",
      },
    },
    runTool("remove_learned_pattern", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const pattern = await prisma.groupItem.findFirst({
        where: {
          id: String(args.id),
          group: { emailAccountId: emailAccount.id },
        },
        select: {
          group: { select: { rule: { select: { organizationRuleId: true } } } },
        },
      });
      if (pattern?.group?.rule?.organizationRuleId)
        throw new SafeError(RULE_MANAGED_BY_ORGANIZATION_ERROR);
      await deleteGroupItem({
        id: String(args.id),
        emailAccountId: emailAccount.id,
      });
      return { emailAccount, removed: true, id: String(args.id) };
    }),
  );

  if (!env.MCP_MAILBOX_TOOLS_ENABLED) return;

  server.registerTool(
    "check_rules_on_content",
    {
      title: "Test rules on content",
      description:
        "Ask which enabled AI rule would match a made-up email text, without touching any mail. Returns the matching rule, its actions and the reason. Uses an AI call.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        content: z.string().trim().min(1).max(20_000),
      },
      annotations: { ...readOnlyAnnotations, title: "Test rules on content" },
    },
    runTool("check_rules_on_content", "mcp:read", async (args) => {
      await assertMcpAiAccess(userId);
      const emailAccount = await account(args);
      const results = await testRulesOnContent({
        emailAccountId: emailAccount.id,
        provider: emailAccount.provider,
        logger,
        content: String(args.content),
      });
      return { emailAccount, results: results.map(serializeRunResult) };
    }),
  );

  server.registerTool(
    "mark_not_cold_email",
    {
      title: "Mark not cold email",
      description:
        "Tell the cold email blocker a flagged sender is wanted: removes its cold email label from up to 500 of the sender's threads and never flags it again. Takes the id from list_cold_emails.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        senderId: z.string().min(1).describe("id from list_cold_emails."),
      },
      annotations: { ...mailboxWriteAnnotations, title: "Mark not cold email" },
    },
    runTool("mark_not_cold_email", "mcp:write", async (args) => {
      const emailAccount = await account(args);
      const result = await markSenderNotCold({
        emailAccountId: emailAccount.id,
        senderId: String(args.senderId),
        logger,
        getEmailProvider: () =>
          createEmailProvider({
            emailAccountId: emailAccount.id,
            provider: emailAccount.provider,
            logger,
          }),
      });
      return { emailAccount, markedNotCold: true, ...result };
    }),
  );

  server.registerTool(
    "run_rules_on_thread",
    {
      title: "Run rules on thread",
      description:
        "Run the automation rules on a thread's latest message (or a given message), as the Process button does, and apply the matching rule's actions: labels, archive, drafts, and any reply, forward or send action the rule holds, which sends mail at once. So a real run needs the mcp:send permission; dryRun only reports what would match and needs mcp:write. A message rules already ran on returns the earlier result unless rerun is set (paid plan).",
      inputSchema: {
        ...mcpAccountSelectorShape,
        threadId: z.string().describe("Thread ID from search_inbox."),
        messageId: z
          .string()
          .optional()
          .describe("A message in the thread; defaults to the latest."),
        dryRun: z.boolean().optional(),
        rerun: z.boolean().optional(),
      },
      annotations: {
        ...mailboxDestructiveAnnotations,
        title: "Run rules on thread",
      },
    },
    runTool("run_rules_on_thread", "mcp:write", async (args) => {
      const dryRun = args.dryRun === true;
      if (!dryRun && !scopes.includes("mcp:send"))
        throw new Error(
          "Missing required permission: mcp:send (a real run can send mail through the rule's reply, forward or send actions; use dryRun to preview).",
        );
      await assertMcpAiAccess(userId);
      const { emailAccount, provider } = await resolveMcpMailbox({
        userId,
        logger,
        ...accountSelector(args),
      });
      const threadId = String(args.threadId);
      const messageId =
        optionalString(args.messageId) ??
        (await provider.getLatestMessageInThread(threadId))?.id;
      if (!messageId) throw new SafeError("Thread not found in this mailbox.");
      const results = await runRulesForMessage({
        emailAccountId: emailAccount.id,
        userId,
        provider: emailAccount.provider,
        logger,
        messageId,
        threadId,
        rerun: args.rerun === true,
        isTest: args.dryRun === true,
      });
      return {
        emailAccount,
        threadId,
        messageId,
        dryRun: args.dryRun === true,
        results: results.map(serializeRunResult),
      };
    }),
  );
}

function parseHistoryCursor(cursor: string | undefined) {
  if (!cursor) return null;
  const split = cursor.indexOf("_");
  const createdAt = new Date(cursor.slice(0, split));
  const id = cursor.slice(split + 1);
  if (split < 1 || !id || Number.isNaN(createdAt.getTime()))
    throw new SafeError(
      "Unknown cursor: pass nextCursor from list_rule_history.",
    );
  return { createdAt, id };
}

async function followUpSettings(emailAccountId: string) {
  const settings = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      followUpAwaitingReplyDays: true,
      followUpNeedsReplyDays: true,
      followUpAutoDraftEnabled: true,
      followUpReminderMode: true,
    },
  });
  if (!settings) throw new SafeError("Email account not found");
  return settings;
}

// The awaiting-reply days and Auto Reminders depend on each other (no days
// turns Auto Reminders off, turning them on from off sets 3 days), so they
// are resolved together. Only the ones given or changed by that are written.
async function autoReminderChanges({
  emailAccountId,
  days,
  requestedMode,
}: {
  emailAccountId: string;
  days: number | null | undefined;
  requestedMode: SaveFollowUpSettingsBody["followUpReminderMode"];
}) {
  if (days === undefined && requestedMode === undefined) return {};
  const current = await followUpSettings(emailAccountId);
  const reminders = resolveAutoReminderSettings({
    days: days === undefined ? current.followUpAwaitingReplyDays : days,
    requestedMode,
    storedMode: current.followUpReminderMode,
  });
  if (reminders.error !== undefined) throw new SafeError(reminders.error);
  return {
    ...(days !== undefined ||
    reminders.days !== current.followUpAwaitingReplyDays
      ? { followUpAwaitingReplyDays: reminders.days }
      : {}),
    ...(requestedMode !== undefined ||
    reminders.mode !== current.followUpReminderMode
      ? { followUpReminderMode: reminders.mode }
      : {}),
  };
}

async function findRule(emailAccountId: string, ruleId: string) {
  const rule = await prisma.rule.findFirst({
    where: { id: ruleId, emailAccountId },
    select: { id: true, name: true, groupId: true, organizationRuleId: true },
  });
  if (!rule) throw new SafeError("Rule not found for the selected mailbox.");
  return rule;
}

function findCategory<T extends { id: string; name: string }>(
  categories: T[],
  ref: string,
) {
  const wanted = ref.trim().toLowerCase();
  const category = categories.find(
    (item) => item.id === ref || item.name.toLowerCase() === wanted,
  );
  if (!category)
    throw new SafeError(
      `Unknown category "${ref}". list_categories shows this mailbox's categories.`,
    );
  return category;
}

function serializeRunResult(result: {
  rule?: { id: string; name: string } | null;
  actionItems?: unknown;
  reason?: string | null;
  status?: string;
  existing?: boolean;
}) {
  const actions = Array.isArray(result.actionItems)
    ? result.actionItems.map((action: Record<string, unknown>) => ({
        type: action.type,
        ...(action.label ? { label: action.label } : {}),
        ...(action.to ? { to: action.to } : {}),
        ...(action.folderName ? { folderName: action.folderName } : {}),
      }))
    : [];
  return {
    rule: result.rule ? { id: result.rule.id, name: result.rule.name } : null,
    actions,
    reason: result.reason ?? null,
    ...(result.status && { status: result.status }),
    ...(result.existing && { existing: true }),
  };
}

// Split conditions store a label's ID, which a client may only know by name,
// so LABEL values are looked up in the mailbox's labels before saving. With
// the mailbox tools off, the split tools must not reach the mailbox, so a
// LABEL value is kept as the label ID it was given.
async function withLabelIds(
  emailAccount: { id: string; provider: string },
  filters: z.infer<typeof splitFiltersShape>,
  logger: Logger,
) {
  if (!env.MCP_MAILBOX_TOOLS_ENABLED) return filters;
  if (!filters.some((filter) => filter.kind === MailSplitFilterKind.LABEL))
    return filters;
  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  const labels = await provider.getLabels({ includeHidden: true });
  return filters.map((filter) => {
    if (filter.kind !== MailSplitFilterKind.LABEL) return filter;
    const ref = String(filter.value ?? "");
    const label = findLabel(labels, ref);
    if (!label)
      throw new SafeError(
        `Unknown label "${ref}". Give a label name or ID from list_labels.`,
      );
    return { ...filter, value: label.id };
  });
}

// An exact ID wins, then an exact name, then a case-insensitive name, which
// counts only when one label has it. IDs are checked across every label
// first, because one label's name can be another label's ID.
function findLabel(labels: { id: string; name: string }[], ref: string) {
  const exact =
    labels.find((label) => label.id === ref) ??
    labels.find((label) => label.name === ref);
  if (exact) return exact;
  const wanted = ref.trim().toLowerCase();
  const loose = labels.filter((label) => label.name.toLowerCase() === wanted);
  if (loose.length > 1)
    throw new SafeError(
      `Several labels match "${ref}" when case is ignored. Give the exact name or ID from list_labels.`,
    );
  return loose[0];
}
