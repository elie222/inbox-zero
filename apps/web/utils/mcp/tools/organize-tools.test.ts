import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import { runRulesForMessage } from "@/utils/ai/choose-rule/run-rules-for-message";
import { updateCategoryForSender } from "@/utils/categorize/senders/categorize";
import { createEmailProvider } from "@/utils/email/provider";
import { getColdEmails } from "@/utils/cold-email/cold-email-senders";
import { addGroupItem, deleteGroupItem } from "@/utils/group/group-item";
import { updateKnowledge } from "@/utils/knowledge/knowledge";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import {
  createMailSplitOrThrow,
  deleteMailSplit,
  updateMailSplit,
} from "@/utils/split-inbox/splits.server";
import { registerOrganizeTools } from "./organize-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env, MCP_MAILBOX_TOOLS_ENABLED: true } };
});
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/split-inbox/splits.server", () => ({
  addSendersToMailSplit: vi.fn(),
  createMailSplitOrThrow: vi.fn(),
  deleteMailSplit: vi.fn(),
  updateMailSplit: vi.fn(),
}));
vi.mock("@/utils/categorize/senders/categorize", () => ({
  updateCategoryForSender: vi.fn(),
}));
vi.mock("@/utils/category.server", () => ({
  getUserCategories: vi.fn(async () => [
    { id: "cat-1", name: "Newsletter", description: null },
  ]),
}));
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/ai/choose-rule/run-rules-for-message", () => ({
  runRulesForMessage: vi.fn(),
  testRulesOnContent: vi.fn(),
}));
vi.mock("@/utils/group/group-item", () => ({
  addGroupItem: vi.fn(),
  deleteGroupItem: vi.fn(),
}));
vi.mock("@/utils/cold-email/cold-email-senders", () => ({
  getColdEmails: vi.fn(),
}));
vi.mock("@/utils/cold-email/cold-email-rule", () => ({
  getColdEmailRule: vi.fn(async () => null),
}));
vi.mock("@/utils/knowledge/knowledge", () => ({
  createKnowledge: vi.fn(),
  updateKnowledge: vi.fn(async () => ({ id: "k-1", title: "Pricing" })),
}));

const logger = createTestLogger();
const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};
const provider = { getLatestMessageInThread: vi.fn(), getLabels: vi.fn() };

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function register(scopes: string[] = ["mcp:read", "mcp:write"]) {
  const tools = new Map<string, { scope: string; handler: Handler }>();
  const ctx = {
    server: {
      registerTool: vi.fn((name: string, _spec: unknown, handler: Handler) => {
        tools.set(name, { ...tools.get(name)!, handler });
      }),
    },
    userId: "user-1",
    scopes,
    logger,
    runTool: (name: string, scope: string, handler: Handler) => {
      tools.set(name, { scope, handler });
      return handler;
    },
  } as unknown as McpToolContext;
  registerOrganizeTools(ctx);
  return tools;
}

function setMailboxTools(enabled: boolean) {
  (env as { MCP_MAILBOX_TOOLS_ENABLED: boolean }).MCP_MAILBOX_TOOLS_ENABLED =
    enabled;
}

function call(name: string, args: Record<string, unknown>, scopes?: string[]) {
  const tool = register(scopes).get(name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  return tool.handler(args);
}

describe("registerOrganizeTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMailboxTools(true);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
    vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
  });

  it("registers every organize tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({
      list_splits: "mcp:read",
      create_split: "mcp:write",
      update_split: "mcp:write",
      delete_split: "mcp:write",
      add_senders_to_split: "mcp:write",
      list_categories: "mcp:read",
      set_sender_category: "mcp:write",
      list_cold_emails: "mcp:read",
      list_follow_ups: "mcp:read",
      get_follow_up_settings: "mcp:read",
      update_follow_up_settings: "mcp:write",
      list_knowledge: "mcp:read",
      create_knowledge: "mcp:write",
      update_knowledge: "mcp:write",
      delete_knowledge: "mcp:write",
      list_rule_history: "mcp:read",
      list_learned_patterns: "mcp:read",
      add_learned_pattern: "mcp:write",
      remove_learned_pattern: "mcp:write",
      check_rules_on_content: "mcp:read",
      mark_not_cold_email: "mcp:write",
      // A real run also needs mcp:send, checked in the handler.
      run_rules_on_thread: "mcp:write",
    });
  });

  it("leaves out tools that touch mail when the mailbox tools are off", () => {
    setMailboxTools(false);
    const names = [...register().keys()];
    expect(names).toContain("list_splits");
    expect(names).toContain("list_knowledge");
    expect(names).not.toContain("mark_not_cold_email");
    expect(names).not.toContain("run_rules_on_thread");
    expect(names).not.toContain("check_rules_on_content");
  });

  it("keeps a split's name and match mode when only its conditions change", async () => {
    const existing = {
      name: "Finance",
      matchAll: false,
      filters: [{ kind: "FROM", value: "@bank.com" }],
    };
    prisma.mailSplit.findFirst.mockResolvedValue(existing as never);

    await call("update_split", {
      id: "split-1",
      filters: [
        { kind: "FROM", value: "@bank.com" },
        { kind: "FROM", value: "@stripe.com" },
      ],
    });

    expect(updateMailSplit).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        id: "split-1",
        name: "Finance",
        matchAll: false,
        filters: [
          expect.objectContaining({ kind: "FROM", value: "@bank.com" }),
          expect.objectContaining({ kind: "FROM", value: "@stripe.com" }),
        ],
        // The kept values come from that read, so a change since must fail.
        expected: existing,
      }),
    );
  });

  it("creates a split with subject and Cc conditions that hides when empty", async () => {
    const { createMailSplitOrThrow } = await import(
      "@/utils/split-inbox/splits.server"
    );
    vi.mocked(createMailSplitOrThrow).mockResolvedValue({
      id: "split-2",
      name: "Reports",
    } as never);
    await call("create_split", {
      name: "Reports",
      filters: [
        { kind: "SUBJECT", value: "weekly report" },
        { kind: "CC", value: "@example.org" },
      ],
      hideWhenEmpty: true,
    });
    expect(createMailSplitOrThrow).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      name: "Reports",
      matchAll: true,
      hideWhenEmpty: true,
      filters: [
        { kind: "SUBJECT", value: "weekly report" },
        { kind: "CC", value: "@example.org" },
      ],
    });
  });

  it("rejects subject text with quotes", async () => {
    await expect(
      call("create_split", {
        name: "Quoted",
        filters: [{ kind: "SUBJECT", value: 'say "hi"' }],
      }),
    ).rejects.toThrow();
  });

  it("changes only Hide when empty when that is all that is given", async () => {
    prisma.mailSplit.findFirst.mockResolvedValue({
      name: "Billing",
      matchAll: false,
      filters: [{ kind: "FROM", value: "@billing.example.com" }],
    } as never);
    await call("update_split", { id: "split-1", hideWhenEmpty: true });
    expect(updateMailSplit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "split-1",
        name: "Billing",
        matchAll: false,
        hideWhenEmpty: true,
      }),
    );
  });

  it("refuses a split without conditions, which could never be deleted", async () => {
    await expect(
      call("create_split", { name: "Empty", filters: [] }),
    ).rejects.toThrow();
    expect(createMailSplitOrThrow).not.toHaveBeenCalled();
  });

  it("stores a label condition by the label's ID when given its name", async () => {
    provider.getLabels.mockResolvedValue([
      { id: "Label_123", name: "Receipts" },
    ]);
    vi.mocked(createMailSplitOrThrow).mockResolvedValue({
      id: "split-2",
      name: "Receipts",
    } as never);

    await call("create_split", {
      name: "Receipts",
      filters: [{ kind: "LABEL", value: "receipts" }],
    });

    expect(createMailSplitOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [
          expect.objectContaining({ kind: "LABEL", value: "Label_123" }),
        ],
      }),
    );
    await expect(
      call("create_split", {
        name: "Nope",
        filters: [{ kind: "LABEL", value: "Nope" }],
      }),
    ).rejects.toThrow('Unknown label "Nope"');
  });

  it("prefers the label with the exact name over one differing only in case", async () => {
    provider.getLabels.mockResolvedValue([
      { id: "Label_lower", name: "receipts" },
      { id: "Label_upper", name: "Receipts" },
    ]);
    vi.mocked(createMailSplitOrThrow).mockResolvedValue({
      id: "split-2",
      name: "Receipts",
    } as never);

    await call("create_split", {
      name: "Receipts",
      filters: [{ kind: "LABEL", value: "Receipts" }],
    });

    expect(createMailSplitOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [
          expect.objectContaining({ kind: "LABEL", value: "Label_upper" }),
        ],
      }),
    );
    // Neither name matches exactly, so the case-insensitive match is unclear.
    await expect(
      call("create_split", {
        name: "Receipts",
        filters: [{ kind: "LABEL", value: "RECEIPTS" }],
      }),
    ).rejects.toThrow('Several labels match "RECEIPTS"');
  });

  it("matches a label's ID before another label's name", async () => {
    // One label is named like the other's ID.
    provider.getLabels.mockResolvedValue([
      { id: "L1", name: "Label_123" },
      { id: "Label_123", name: "X" },
    ]);
    vi.mocked(createMailSplitOrThrow).mockResolvedValue({
      id: "split-2",
      name: "X",
    } as never);

    await call("create_split", {
      name: "X",
      filters: [{ kind: "LABEL", value: "Label_123" }],
    });

    expect(createMailSplitOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [
          expect.objectContaining({ kind: "LABEL", value: "Label_123" }),
        ],
      }),
    );
  });

  it("refuses to change the split without conditions, the plain inbox", async () => {
    prisma.mailSplit.findFirst.mockResolvedValue({
      name: "All",
      matchAll: true,
      filters: [],
    } as never);

    await expect(
      call("update_split", {
        id: "split-all",
        filters: [{ kind: "UNREAD" }],
      }),
    ).rejects.toThrow("Split not found or cannot be changed.");
    await expect(
      call("update_split", { id: "split-all", name: "Everything" }),
    ).rejects.toThrow("Split not found or cannot be changed.");
    expect(updateMailSplit).not.toHaveBeenCalled();
  });

  it("keeps split label values as given, without the mailbox, when the mailbox tools are off", async () => {
    setMailboxTools(false);
    vi.mocked(createMailSplitOrThrow).mockResolvedValue({
      id: "split-2",
      name: "Receipts",
    } as never);
    prisma.mailSplit.findFirst.mockResolvedValue({
      name: "Receipts",
      matchAll: true,
      filters: [{ kind: "FROM", value: "@shop.com" }],
    } as never);

    await call("create_split", {
      name: "Receipts",
      filters: [{ kind: "LABEL", value: "Label_123" }],
    });
    await call("update_split", {
      id: "split-2",
      filters: [{ kind: "LABEL", value: "Label_123" }],
    });

    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(provider.getLabels).not.toHaveBeenCalled();
    expect(createMailSplitOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [
          expect.objectContaining({ kind: "LABEL", value: "Label_123" }),
        ],
      }),
    );
    expect(updateMailSplit).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [
          expect.objectContaining({ kind: "LABEL", value: "Label_123" }),
        ],
      }),
    );
  });

  it("lists cold emails with the status values the tool takes", async () => {
    vi.mocked(getColdEmails).mockResolvedValue({
      coldEmails: [
        {
          id: "gi-1",
          fromEmail: "sales@example.com",
          status: "USER_REJECTED_COLD",
        },
      ],
      totalPages: 1,
    } as never);

    const result = await call("list_cold_emails", { status: "not_cold" });

    expect(result).toMatchObject({
      coldEmails: [{ id: "gi-1", status: "not_cold" }],
      totalPages: 1,
    });
    expect(getColdEmails).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "USER_REJECTED_COLD" }),
      1,
    );

    await call("list_cold_emails", {});
    expect(getColdEmails).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "AI_LABELED_COLD" }),
      1,
    );
  });

  it("changes only the knowledge field given", async () => {
    prisma.knowledge.findFirst.mockResolvedValue({ id: "k-1" } as never);
    await call("update_knowledge", { id: "k-1", title: "Pricing" });
    expect(updateKnowledge).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      userId: "user-1",
      id: "k-1",
      title: "Pricing",
      content: undefined,
    });
  });

  it("refuses a split of another mailbox", async () => {
    prisma.mailSplit.findFirst.mockResolvedValue(null);
    await expect(
      call("update_split", { id: "foreign", name: "Mine" }),
    ).rejects.toThrow("Split not found");
    expect(prisma.mailSplit.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "foreign",
          emailAccountId: "acc-1",
        }),
      }),
    );
    expect(updateMailSplit).not.toHaveBeenCalled();
  });

  it("files a sender under a category named in any case", async () => {
    await call("set_sender_category", {
      sender: "news@example.com",
      category: "newsletter",
    });
    expect(updateCategoryForSender).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      sender: "news@example.com",
      categoryId: "cat-1",
    });
    await expect(
      call("set_sender_category", {
        sender: "news@example.com",
        category: "Receipts",
      }),
    ).rejects.toThrow('Unknown category "Receipts"');
  });

  it("runs the rules on a thread's latest message, as a dry run when asked", async () => {
    provider.getLatestMessageInThread.mockResolvedValue({ id: "msg-9" });
    vi.mocked(runRulesForMessage).mockResolvedValue([
      {
        rule: { id: "r1", name: "Receipts" } as never,
        actionItems: [{ type: "LABEL", label: "Receipt" } as never],
        reason: "It is a receipt",
        status: "APPLIED",
        createdAt: new Date(),
      },
    ]);

    const result = await call("run_rules_on_thread", {
      threadId: "thread-1",
      dryRun: true,
    });

    expect(runRulesForMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        userId: "user-1",
        threadId: "thread-1",
        messageId: "msg-9",
        isTest: true,
        rerun: false,
      }),
    );
    expect(result).toMatchObject({
      results: [
        {
          rule: { id: "r1", name: "Receipts" },
          actions: [{ type: "LABEL", label: "Receipt" }],
        },
      ],
    });
  });

  it("runs the rules for real only with the send permission", async () => {
    provider.getLatestMessageInThread.mockResolvedValue({ id: "msg-9" });
    vi.mocked(runRulesForMessage).mockResolvedValue([]);

    await expect(
      call("run_rules_on_thread", { threadId: "thread-1" }),
    ).rejects.toThrow("mcp:send");
    expect(runRulesForMessage).not.toHaveBeenCalled();

    await call("run_rules_on_thread", { threadId: "thread-1" }, [
      "mcp:read",
      "mcp:write",
      "mcp:send",
    ]);
    expect(runRulesForMessage).toHaveBeenCalledWith(
      expect.objectContaining({ isTest: false }),
    );
  });

  it("pages rule history with a cursor that breaks timestamp ties by id", async () => {
    const createdAt = new Date("2026-12-01T10:00:00.000Z");
    prisma.executedRule.findMany.mockResolvedValue([
      { id: "er-2", createdAt },
    ] as never);

    const page = (await call("list_rule_history", { limit: 1 })) as {
      nextCursor: string;
    };
    expect(page.nextCursor).toBe("2026-12-01T10:00:00.000Z_er-2");

    await call("list_rule_history", { limit: 1, cursor: page.nextCursor });
    expect(prisma.executedRule.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { createdAt: { lt: createdAt } },
            { createdAt, id: { lt: "er-2" } },
          ],
        }),
      }),
    );
  });

  it("says when deleting a split moved Split notifications to High priority", async () => {
    vi.mocked(deleteMailSplit).mockResolvedValueOnce({
      notificationsReset: true,
    });
    await expect(call("delete_split", { id: "split-1" })).resolves.toEqual(
      expect.objectContaining({
        deleted: true,
        notificationModeChangedTo: "HIGH_PRIORITY",
      }),
    );
    vi.mocked(deleteMailSplit).mockResolvedValueOnce({
      notificationsReset: false,
    });
    await expect(
      call("delete_split", { id: "split-2" }),
    ).resolves.not.toHaveProperty("notificationModeChangedTo");
  });

  it("writes only the follow-up settings given", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpAwaitingReplyDays: 3,
      followUpNeedsReplyDays: null,
      followUpAutoDraftEnabled: true,
    } as never);

    await call("update_follow_up_settings", { followUpNeedsReplyDays: null });

    // A value read earlier is never written back over someone else's change.
    expect(prisma.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "acc-1" },
      data: { followUpNeedsReplyDays: null },
    });
  });

  it("reads and sets the Auto Reminders mode, starting the days at the default", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpAwaitingReplyDays: null,
      followUpNeedsReplyDays: null,
      followUpAutoDraftEnabled: false,
      followUpReminderMode: "OFF",
    } as never);

    const read = await call("get_follow_up_settings", {});
    expect(read).toMatchObject({ followUpReminderMode: "OFF" });

    await call("update_follow_up_settings", {
      followUpReminderMode: "EXTERNAL",
    });
    expect(prisma.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "acc-1" },
      data: expect.objectContaining({
        followUpReminderMode: "EXTERNAL",
        followUpAwaitingReplyDays: 3,
      }),
    });
  });

  it("keeps the Auto Reminders mode when it is left out", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpAwaitingReplyDays: 2,
      followUpNeedsReplyDays: null,
      followUpAutoDraftEnabled: false,
      followUpReminderMode: "AI",
    } as never);

    await call("update_follow_up_settings", { followUpAwaitingReplyDays: 5 });
    // The stored mode stays as it is and is not written back.
    expect(prisma.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "acc-1" },
      data: { followUpAwaitingReplyDays: 5 },
    });
  });

  it("writes only the Auto Reminders mode when the days already allow it", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpAwaitingReplyDays: 4,
      followUpNeedsReplyDays: 2,
      followUpAutoDraftEnabled: true,
      followUpReminderMode: "OFF",
    } as never);

    await call("update_follow_up_settings", { followUpReminderMode: "AI" });
    expect(prisma.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "acc-1" },
      data: { followUpReminderMode: "AI" },
    });
  });

  it("turns Auto Reminders off when the awaiting days are cleared with no mode", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpAwaitingReplyDays: 3,
      followUpNeedsReplyDays: null,
      followUpAutoDraftEnabled: false,
      followUpReminderMode: "AI",
    } as never);

    await call("update_follow_up_settings", {
      followUpAwaitingReplyDays: null,
    });
    expect(prisma.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "acc-1" },
      data: expect.objectContaining({
        followUpAwaitingReplyDays: null,
        followUpReminderMode: "OFF",
      }),
    });
  });

  it("refuses to clear the awaiting days while asking for Auto Reminders that are on", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      followUpAwaitingReplyDays: 3,
      followUpNeedsReplyDays: null,
      followUpAutoDraftEnabled: false,
      followUpReminderMode: "AI",
    } as never);

    await expect(
      call("update_follow_up_settings", {
        followUpAwaitingReplyDays: null,
        followUpReminderMode: "EXTERNAL",
      }),
    ).rejects.toThrow("Auto Reminders need");
    expect(prisma.emailAccount.update).not.toHaveBeenCalled();
  });

  it("creates a rule's pattern group on its first learned pattern", async () => {
    prisma.rule.findFirst.mockResolvedValue({
      id: "r1",
      name: "Receipts",
      groupId: null,
    } as never);
    prisma.group.create.mockResolvedValue({ id: "g1" } as never);

    await call("add_learned_pattern", {
      ruleId: "r1",
      type: "FROM",
      value: "@shop.com",
    });

    expect(prisma.group.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ emailAccountId: "acc-1" }),
      }),
    );
    expect(addGroupItem).toHaveBeenCalledWith({
      groupId: "g1",
      type: "FROM",
      value: "@shop.com",
      exclude: false,
    });
  });

  it("refuses to change the learned patterns of an organization's rule", async () => {
    prisma.rule.findFirst.mockResolvedValue({
      id: "r1",
      name: "Receipts",
      groupId: "g1",
      organizationRuleId: "org-rule",
    } as never);
    await expect(
      call("add_learned_pattern", {
        ruleId: "r1",
        type: "FROM",
        value: "@shop.com",
      }),
    ).rejects.toThrow("managed by your organization");
    expect(addGroupItem).not.toHaveBeenCalled();
    expect(prisma.group.create).not.toHaveBeenCalled();

    prisma.groupItem.findFirst.mockResolvedValue({
      group: { rule: { organizationRuleId: "org-rule" } },
    } as never);
    await expect(
      call("remove_learned_pattern", { id: "item-1" }),
    ).rejects.toThrow("managed by your organization");
    expect(prisma.groupItem.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "item-1", group: { emailAccountId: "acc-1" } },
      }),
    );
    expect(deleteGroupItem).not.toHaveBeenCalled();

    prisma.groupItem.findFirst.mockResolvedValue({
      group: { rule: { organizationRuleId: null } },
    } as never);
    await call("remove_learned_pattern", { id: "item-1" });
    expect(deleteGroupItem).toHaveBeenCalledWith({
      id: "item-1",
      emailAccountId: "acc-1",
    });
  });
});
