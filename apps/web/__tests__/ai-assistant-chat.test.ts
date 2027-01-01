import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelMessage } from "ai";
import {
  createTestLogger,
  getEmailAccount,
  getMockMessage,
} from "@/__tests__/helpers";
import {
  ActionType,
  DraftEmailStatus,
  GroupItemType,
} from "@/generated/prisma/enums";

const {
  envState,
  mockToolCallAgentStream,
  mockAttribution,
  mockCreateEmailProvider,
  mockPosthogCaptureEvent,
  mockUnsubscribeSenderAndMark,
  mockPrisma,
  mockArchiveCategory,
  mockGetCategoryOverview,
  mockStartBulkCategorization,
  mockGetCategorizationProgress,
  mockGetCategorizationStatusSnapshot,
  mockIsIntegrationActionEnabledForUserId,
} = vi.hoisted(() => ({
  envState: {
    sendEmailEnabled: true,
    autoDraftDisabled: false,
    webhookActionsEnabled: true,
  },
  mockToolCallAgentStream: vi.fn(),
  mockAttribution: vi
    .fn()
    .mockResolvedValue({ object: { approvedIndices: [0] } }),
  mockCreateEmailProvider: vi.fn(),
  mockPosthogCaptureEvent: vi.fn(),
  mockUnsubscribeSenderAndMark: vi.fn(),
  mockPrisma: {
    $queryRaw: vi.fn(),
    emailAccount: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    rule: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    ruleHistory: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({}),
    },
    knowledge: {
      create: vi.fn(),
    },
    chatMemory: {
      create: vi.fn(),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    calendarConnection: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    executedRule: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  },
  mockArchiveCategory: vi.fn(),
  mockGetCategoryOverview: vi.fn(),
  mockStartBulkCategorization: vi.fn(),
  mockGetCategorizationProgress: vi.fn(),
  mockGetCategorizationStatusSnapshot: vi.fn(),
  mockIsIntegrationActionEnabledForUserId: vi.fn().mockResolvedValue(false),
}));

vi.mock("@/utils/llms/use-cases", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/llms/use-cases")>()),
  getModelForUseCase: () => ({}),
}));
vi.mock("@/utils/llms", () => ({
  toolCallAgentStream: mockToolCallAgentStream,
  createGenerateObject: () => mockAttribution,
}));

vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: mockCreateEmailProvider,
}));

vi.mock("@/utils/posthog", () => ({
  posthogCaptureEvent: mockPosthogCaptureEvent,
}));

vi.mock("@/utils/integration-action.server", () => ({
  isIntegrationActionEnabledForUserId: mockIsIntegrationActionEnabledForUserId,
}));

vi.mock("@/utils/senders/unsubscribe", () => ({
  unsubscribeSenderAndMark: mockUnsubscribeSenderAndMark,
}));

vi.mock("@/utils/categorize/senders/archive-category", () => ({
  archiveCategory: mockArchiveCategory,
}));

vi.mock("@/utils/categorize/senders/get-category-overview", () => ({
  getCategoryOverview: mockGetCategoryOverview,
}));

vi.mock("@/utils/categorize/senders/start-bulk-categorization", () => ({
  startBulkCategorization: mockStartBulkCategorization,
}));

vi.mock("@/utils/redis/categorization-progress", () => ({
  getCategorizationProgress: mockGetCategorizationProgress,
  getCategorizationStatusSnapshot: mockGetCategorizationStatusSnapshot,
}));

vi.mock("@/utils/prisma", () => ({
  default: mockPrisma,
}));

vi.mock("@/env", () => ({
  env: {
    get NEXT_PUBLIC_EMAIL_SEND_ENABLED() {
      return envState.sendEmailEnabled;
    },
    get NEXT_PUBLIC_AUTO_DRAFT_DISABLED() {
      return envState.autoDraftDisabled;
    },
    get NEXT_PUBLIC_WEBHOOK_ACTION_ENABLED() {
      return envState.webhookActionsEnabled;
    },
    NEXT_PUBLIC_BRAND_NAME: "Inbox Zero",
  },
}));

const logger = createTestLogger();

const baseMessages: ModelMessage[] = [
  {
    role: "user",
    content: "Give me an inbox update.",
  },
];

async function loadAssistantChatModule({
  emailSend,
  autoDraftDisabled = false,
  webhookActions = true,
}: {
  emailSend: boolean;
  autoDraftDisabled?: boolean;
  webhookActions?: boolean;
}) {
  envState.sendEmailEnabled = emailSend;
  envState.autoDraftDisabled = autoDraftDisabled;
  envState.webhookActionsEnabled = webhookActions;
  vi.resetModules();
  return await import("@/utils/ai/assistant/chat");
}

async function captureToolSet(
  emailSend = true,
  provider: "google" | "microsoft" = "google",
  messages: ModelMessage[] = baseMessages,
) {
  const { aiProcessAssistantChat } = await loadAssistantChatModule({
    emailSend,
  });
  const user = getEmailAccount();
  user.account.provider = provider;

  mockToolCallAgentStream.mockResolvedValue({
    toUIMessageStreamResponse: vi.fn(),
  });

  await aiProcessAssistantChat({
    messages,
    conversationMessagesForMemory: messages,
    emailAccountId: "email-account-id",
    user,
    logger,
  });

  return withToolExecutionOptions(
    mockToolCallAgentStream.mock.calls[0][0].tools,
    messages,
  );
}

async function captureCalendarChat(
  connections: Array<{ provider: string; refreshToken: string | null }>,
) {
  mockPrisma.calendarConnection.findMany.mockResolvedValue(connections);

  const { aiProcessAssistantChat } = await loadAssistantChatModule({
    emailSend: true,
  });

  mockToolCallAgentStream.mockResolvedValue({
    toUIMessageStreamResponse: vi.fn(),
  });

  await aiProcessAssistantChat({
    messages: baseMessages,
    emailAccountId: "email-account-id",
    user: getEmailAccount(),
    logger,
  });

  return mockToolCallAgentStream.mock.calls[0][0];
}

describe("aiProcessAssistantChat", () => {
  // Each test re-imports the chat module after resetting modules; transforming
  // its import graph once here keeps that cost out of the first test's timeout.
  beforeAll(async () => {
    await import("@/utils/ai/assistant/chat");
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    envState.sendEmailEnabled = true;
    envState.autoDraftDisabled = false;
    envState.webhookActionsEnabled = true;
    mockPrisma.calendarConnection.findMany.mockResolvedValue([]);
  });

  it("ties reply language to the source email unless the user overrides it", async () => {
    const tools = await captureToolSet();
    const system =
      mockToolCallAgentStream.mock.lastCall?.[0].messages[0].content;

    for (const guidance of [system, tools.replyEmail.description]) {
      expect.soft(guidance).toContain("language of the email being replied to");
      expect.soft(guidance).toContain("new body, not quoted history");
      expect.soft(guidance).toContain("not the chat language");
      expect
        .soft(guidance)
        .toContain("unless the user explicitly requests another language");
    }
  });

  it("registers expected core and send tools when email sending is enabled", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
    });

    const args = mockToolCallAgentStream.mock.lastCall?.[0];

    expect(args).toBeDefined();

    expect(args.messages[0].role).toBe("system");
    expect(args.tools.getAccountOverview).toBeDefined();
    expect(args.tools.getSenderCategoryOverview).toBeDefined();
    expect(args.tools.startSenderCategorization).toBeDefined();
    expect(args.tools.getSenderCategorizationStatus).toBeDefined();
    expect(args.tools.manageSenderCategory).toBeDefined();
    expect(args.tools.getAssistantCapabilities).toBeDefined();
    expect(args.tools.searchInbox).toBeDefined();
    expect(args.tools.readEmail).toBeDefined();
    expect(args.tools.listLabels).toBeDefined();
    expect(args.tools.createOrGetLabel).toBeDefined();
    expect(args.tools.manageInbox).toBeDefined();
    expect(args.tools.updateAssistantSettings).toBeDefined();
    expect(args.tools.sendEmail).toBeDefined();
    expect(args.tools.forwardEmail).toBeDefined();
  }, 30_000);

  it.each([
    ["web", 720_000],
    ["messaging", 60_000],
  ] as const)(
    "continues %s tool calls without a step cap and reserves time for a final response",
    async (responseSurface, toolBudgetMs) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

      try {
        const { aiProcessAssistantChat } = await loadAssistantChatModule({
          emailSend: true,
        });

        mockToolCallAgentStream.mockResolvedValue({
          toUIMessageStreamResponse: vi.fn(),
        });

        await aiProcessAssistantChat({
          messages: baseMessages,
          emailAccountId: "email-account-id",
          user: getEmailAccount(),
          responseSurface,
          logger,
        });

        const args = mockToolCallAgentStream.mock.lastCall?.[0];

        expect(args.maxSteps).toBeUndefined();
        expect(args.stopWhen()).toBe(false);

        vi.advanceTimersByTime(toolBudgetMs - 1);
        const toolStep = await args.prepareStep({ messages: baseMessages });
        expect(toolStep.activeTools).toBeUndefined();
        expect(toolStep.toolChoice).toBeUndefined();

        vi.advanceTimersByTime(1);
        expect(
          await args.prepareStep({ messages: baseMessages }),
        ).toMatchObject({
          activeTools: [],
          toolChoice: "none",
        });
      } finally {
        vi.useRealTimers();
      }
    },
    30_000,
  );

  it.each([
    ["slack"],
    ["teams"],
    ["telegram"],
  ] as const)("keeps send-email tools for %s messaging chats when enabled", async (messagingPlatform) => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      responseSurface: "messaging",
      messagingPlatform,
      logger,
    });

    const args = mockToolCallAgentStream.mock.lastCall?.[0];

    expect(args).toBeDefined();
    expect(args.tools.sendEmail).toBeDefined();
    expect(args.tools.replyEmail).toBeDefined();
    expect(args.tools.forwardEmail).toBeDefined();
  });

  it("omits sendEmail tool when email sending is disabled", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: false,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    expect(args.tools.sendEmail).toBeUndefined();
    expect(args.tools.forwardEmail).toBeUndefined();
  });

  it.each([
    {
      title: "omits calendar tools when the account has no connection",
      connections: [],
      enabled: false,
    },
    {
      title:
        "includes calendar tools when a connected google calendar has a refresh token",
      connections: [{ provider: "google", refreshToken: "refresh-token" }],
      enabled: true,
    },
    {
      title:
        "includes calendar tools when a connected microsoft calendar has a refresh token",
      connections: [{ provider: "microsoft", refreshToken: "refresh-token" }],
      enabled: true,
    },
    {
      title:
        "omits calendar tools when the only connection has no refresh token",
      connections: [{ provider: "google", refreshToken: null }],
      enabled: false,
    },
    {
      title:
        "omits calendar tools when the only connection uses an unsupported provider",
      connections: [{ provider: "fastmail", refreshToken: "refresh-token" }],
      enabled: false,
    },
    {
      title:
        "includes calendar tools when one connection is usable and another is not",
      connections: [
        { provider: "google", refreshToken: null },
        { provider: "microsoft", refreshToken: "refresh-token" },
      ],
      enabled: true,
    },
  ])("$title", async ({ connections, enabled }) => {
    const args = await captureCalendarChat(connections);
    const systemPrompt = String(args.messages[0].content);

    expect(mockPrisma.calendarConnection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          emailAccountId: "email-account-id",
          isConnected: true,
        },
      }),
    );
    expect(systemPrompt).toContain("calendar or inbox date-range tools");
    expect(systemPrompt).not.toContain("Do not call a calendar tool");

    if (enabled) {
      expect(args.tools.getCalendarEvents).toBeDefined();
      expect(systemPrompt).not.toContain("connect a calendar");
      return;
    }

    expect(args.tools.getCalendarEvents).toBeUndefined();
    expect(systemPrompt).toContain("connect a calendar in settings");
  });

  it("tells the model when the calendar connection lookup fails", async () => {
    const error = new Error(
      "db down postgres://user:secret@localhost/db bearer session-token\n    at Connection.connect",
    );
    mockPrisma.calendarConnection.findMany.mockRejectedValue(error);
    const errorSpy = vi.spyOn(logger, "error");

    const tools = await captureToolSet();
    const systemPrompt = String(
      mockToolCallAgentStream.mock.calls[0][0].messages[0].content,
    );

    expect(tools.getCalendarEvents).toBeUndefined();
    expect(systemPrompt).toContain(
      "Checking the calendar connection failed (Error: db down postgres://[redacted]@localhost/db bearer [redacted])",
    );
    expect(systemPrompt).toContain(
      "reconnect their calendar in settings or try again",
    );
    expect(systemPrompt).not.toContain("secret");
    expect(systemPrompt).not.toContain("Connection.connect");
    expect(errorSpy).toHaveBeenCalledWith(
      "Failed to check calendar connection for chat tools",
      expect.objectContaining({ error }),
    );
    errorSpy.mockRestore();
  });

  it("uses one email-capabilities block when send and draft-reply are both disabled", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: false,
      autoDraftDisabled: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
    });

    const systemPrompt = String(
      mockToolCallAgentStream.mock.calls[0][0].messages[0].content,
    );

    expect(systemPrompt).toContain("Email capabilities:");
    expect(systemPrompt).toContain(
      "Email sending actions are disabled in this environment. sendEmail, replyEmail, and forwardEmail tools are unavailable.",
    );
    expect(systemPrompt).toContain(
      "Draft reply rule actions are disabled in this environment.",
    );
    expect(systemPrompt).not.toContain("Email sending:");
    expect(systemPrompt).not.toContain("Draft replies in rules:");
  });

  it("uses the same email-capabilities block when send is disabled but draft-reply rules remain available", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: false,
      autoDraftDisabled: false,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
    });

    const systemPrompt = String(
      mockToolCallAgentStream.mock.calls[0][0].messages[0].content,
    );

    expect(systemPrompt).toContain("Email capabilities:");
    expect(systemPrompt).toContain(
      "Draft reply rule actions are available for automation.",
    );
    expect(systemPrompt).toContain(
      "Do not treat rule-based draft actions as a substitute for disabled chat send tools unless the user explicitly asks for automation.",
    );
    expect(systemPrompt).not.toContain("Email sending:");
    expect(systemPrompt).not.toContain("Draft replies in rules:");
  });

  it("keeps send guidance but removes draft-reply rule guidance when draft replies are disabled", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
      autoDraftDisabled: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
    });

    const systemPrompt = String(
      mockToolCallAgentStream.mock.calls[0][0].messages[0].content,
    );

    expect(systemPrompt).toContain("Email capabilities:");
    expect(systemPrompt).toContain(
      "sendEmail, replyEmail, and forwardEmail prepare a pending action only. No email is sent yet.",
    );
    expect(systemPrompt).toContain(
      "Draft reply rule actions are disabled in this environment.",
    );
    expect(systemPrompt).toContain(
      "Do not create or suggest draft-reply automation.",
    );
    expect(systemPrompt).not.toContain("Email sending:");
    expect(systemPrompt).not.toContain("Draft replies in rules:");
  });

  it("warns that chat-uploaded files cannot be used as outgoing email attachments", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      responseSurface: "messaging",
      messagingPlatform: "telegram",
      logger,
    });

    const systemPrompt = String(
      mockToolCallAgentStream.mock.calls[0][0].messages[0].content,
    );

    expect(systemPrompt).toContain(
      "Chat-uploaded files are not available as outgoing email attachments.",
    );
    expect(systemPrompt).toContain(
      "do not call sendEmail, replyEmail, or forwardEmail for that file",
    );
  });

  it("guides rule recommendations through existing rules and inbox evidence", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: [
        {
          role: "user",
          content: "Give me some ideas of rules I could add.",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const systemPrompt = String(args.messages[0].content);

    expect(systemPrompt).toContain("Rule suggestions:");
    expect(systemPrompt).toContain(
      "call getUserRulesAndSettings first, then inspect enough inbox evidence",
    );
    expect(systemPrompt).toContain(
      "Treat existing labels as context, not a constraint",
    );
    expect(systemPrompt).toContain(
      "Use <rule-suggestions> with exactly one self-contained <rule-suggestion",
    );
    expect(systemPrompt).toContain(
      "Always set name to a short, descriptive rule title",
    );
    expect(args.tools.getUserRulesAndSettings.description).toContain(
      "Retrieve the latest rules and personal instructions for the user",
    );
    expect(args.tools.searchInbox.description).toContain(
      "Search inbox messages and return concise message metadata",
    );
  });

  it("does not expose webhook rule actions when webhook actions are disabled", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
      webhookActions: false,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
    });

    const tools = withToolExecutionOptions(
      mockToolCallAgentStream.mock.calls[0][0].tools,
      baseMessages,
    );

    expect(
      await getToolInputError(tools, "createRule", getWebhookRuleInput()),
    ).not.toBeNull();
    expect(
      await getToolInputError(tools, "updateRule", {
        ruleName: "Webhook",
        updates: {
          actions: getWebhookRuleActionsInput().actions,
        },
      }),
    ).not.toBeNull();
  });

  it("accepts sparse rule action fields for createRule and updateRule", async () => {
    const tools = await captureToolSet(true);

    expect(
      await getToolInputError(tools, "createRule", {
        name: "Finance",
        condition: {
          conditionalOperator: null,
          aiInstructions: null,
          static: {
            from: "@billing.example",
          },
        },
        actions: [
          {
            type: ActionType.LABEL,
            fields: {
              label: "Finance",
            },
            delayInMinutes: null,
          },
          {
            type: ActionType.ARCHIVE,
            fields: {},
            delayInMinutes: null,
          },
        ],
      }),
    ).toBeNull();

    expect(
      await getToolInputError(tools, "updateRule", {
        ruleName: "Finance",
        updates: {
          actions: [
            {
              type: ActionType.LABEL,
              fields: {
                label: "Finance",
              },
              delayInMinutes: null,
            },
            {
              type: ActionType.ARCHIVE,
              fields: {},
              delayInMinutes: null,
            },
          ],
        },
      }),
    ).toBeNull();
  });

  it("rejects updateRule payloads that omit required action fields", async () => {
    const tools = await captureToolSet(true);

    expect(
      await getToolInputError(tools, "updateRule", {
        ruleName: "Finance",
        updates: {
          actions: [
            {
              type: ActionType.LABEL,
              fields: {},
              delayInMinutes: null,
            },
          ],
        },
      }),
    ).not.toBeNull();

    expect(
      await getToolInputError(tools, "updateRule", {
        ruleName: "Webhook",
        updates: {
          actions: [
            {
              type: ActionType.CALL_WEBHOOK,
              fields: {},
              delayInMinutes: null,
            },
          ],
        },
      }),
    ).not.toBeNull();
  });

  it("gates MOVE_FOLDER rule actions by provider", async () => {
    const googleTools = await captureToolSet(true, "google");
    vi.clearAllMocks();
    const microsoftTools = await captureToolSet(true, "microsoft");

    expect(
      await getToolInputError(googleTools, "updateRule", {
        ruleName: "Finance",
        updates: {
          actions: [
            {
              type: ActionType.MOVE_FOLDER,
              fields: {
                folderName: "Archive",
              },
              delayInMinutes: null,
            },
          ],
        },
      }),
    ).not.toBeNull();

    expect(
      await getToolInputError(microsoftTools, "updateRule", {
        ruleName: "Finance",
        updates: {
          actions: [
            {
              type: ActionType.MOVE_FOLDER,
              fields: {
                folderName: "Archive",
              },
              delayInMinutes: null,
            },
          ],
        },
      }),
    ).toBeNull();
  });

  it("adds OpenAI prompt cache key when chatId is provided", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      chatId: "chat-123",
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    expect(args.providerOptions).toMatchObject({
      openai: {
        promptCacheKey: "assistant-chat:chat-123",
      },
    });
  });

  it("places context between history and latest message for cache-friendly ordering", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: [
        { role: "user", content: "first user message" },
        { role: "assistant", content: "assistant response" },
        { role: "user", content: "latest user message" },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      memories: [{ content: "Remember this", date: "2026-02-18" }],
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    expect(args.messages[1]).toMatchObject({
      role: "user",
      content: "first user message",
    });
    expect(args.messages[2]).toMatchObject({
      role: "assistant",
      content: "assistant response",
    });
    expect(args.messages[3].role).toBe("user");
    expect(args.messages[3].content).toContain("Current timestamp:");
    expect(args.messages[4].role).toBe("user");
    expect(args.messages[4].content).toContain(
      "Memories from previous conversations:",
    );
    expect(args.messages[4].content).toContain("[End of automated context");
    expect(args.messages.at(-1)).toMatchObject({
      role: "user",
      content: "latest user message",
    });
  });

  it("adds anthropic cache breakpoints to the system prompt, history, and latest message", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: [
        { role: "user", content: "history user" },
        { role: "assistant", content: "history assistant" },
        { role: "user", content: "latest user" },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const cacheControls = args.messages.map(
      (message: ModelMessage) =>
        message.providerOptions?.anthropic?.cacheControl,
    );
    // OpenRouter ignores cache control on assistant messages, so history's
    // breakpoint sits on the user message before the reply.
    expect(cacheControls).toEqual([
      { type: "ephemeral" },
      { type: "ephemeral" },
      undefined,
      undefined,
      { type: "ephemeral" },
    ]);
  });

  it("keeps the system prompt and cached history prefix identical across turns", async () => {
    vi.useFakeTimers();

    try {
      const { aiProcessAssistantChat } = await loadAssistantChatModule({
        emailSend: true,
      });
      mockToolCallAgentStream.mockResolvedValue({
        toUIMessageStreamResponse: vi.fn(),
      });

      const secondTurn: ModelMessage[] = [
        { role: "user", content: "What came in today?" },
        { role: "assistant", content: "Two newsletters and a receipt." },
        { role: "user", content: "Archive the newsletters." },
      ];
      const thirdTurn: ModelMessage[] = [
        ...secondTurn,
        { role: "assistant", content: "Archived both newsletters." },
        { role: "user", content: "Anything from yesterday?" },
      ];

      vi.setSystemTime(new Date("2026-03-02T09:15:00.123Z"));
      await aiProcessAssistantChat({
        messages: secondTurn,
        emailAccountId: "email-account-id",
        user: getEmailAccount(),
        logger,
        chatId: "chat-1",
        memories: [{ content: "Prefers short replies", date: "2026-02-18" }],
      });

      vi.setSystemTime(new Date("2026-03-02T09:17:42.456Z"));
      await aiProcessAssistantChat({
        messages: thirdTurn,
        emailAccountId: "email-account-id",
        user: getEmailAccount(),
        logger,
        chatId: "chat-1",
        memories: [
          { content: "Prefers short replies", date: "2026-02-18" },
          { content: "Works at Acme", date: "2026-03-02" },
        ],
      });

      const [second, third] = mockToolCallAgentStream.mock.calls.map(
        ([args]) => args.messages as ModelMessage[],
      );
      const withoutCacheControl = (messages: ModelMessage[]) =>
        messages.map(({ role, content }) => ({ role, content }));

      expect(third[0]).toEqual(second[0]);
      // The second turn's history breakpoint covers the system prompt and
      // its history, which the third turn must repeat exactly to reuse it.
      const secondTurnHistoryEnd = second.findIndex(
        (message, index) =>
          index > 0 && message.providerOptions?.anthropic?.cacheControl,
      );
      expect(secondTurnHistoryEnd).toBe(1);
      expect(
        withoutCacheControl(third.slice(0, secondTurnHistoryEnd + 1)),
      ).toEqual(withoutCacheControl(second.slice(0, secondTurnHistoryEnd + 1)));
      expect(withoutCacheControl(third.slice(0, 5))).toEqual(
        withoutCacheControl([second[0], ...thirdTurn.slice(0, -1)]),
      );

      for (const [messages, timestamp] of [
        [second, "2026-03-02T09:15:00.123Z"],
        [third, "2026-03-02T09:17:42.456Z"],
      ] as const) {
        expect(messages[0].content).not.toContain(timestamp);
        const timeMessage = messages.find(
          (message) =>
            typeof message.content === "string" &&
            message.content.includes(timestamp),
        );
        expect(timeMessage?.role).toBe("user");
        expect(timeMessage?.content).toContain("User timezone:");
        // Before the memories and the latest user message.
        expect(messages.indexOf(timeMessage!)).toBe(messages.length - 3);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses systemType (not rule name) to detect conversation status fix context", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: [
        {
          role: "user",
          content: "Fix this classification",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      context: {
        type: "fix-rule",
        message: {
          id: "message-1",
          threadId: "thread-1",
          snippet: "test snippet",
          headers: {
            from: "sender@example.com",
            to: "user@example.com",
            subject: "Subject",
            date: new Date().toISOString(),
          },
        },
        results: [
          {
            // Intentionally non-conversation name; detection should key off systemType
            ruleName: "Custom Renamed Rule",
            systemType: "TO_REPLY",
            reason: "matched",
          },
        ],
        expected: "none",
      },
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const hiddenContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" && message.content.startsWith("Hidden context"),
    );

    expect(hiddenContext?.content).toContain(
      "This fix is about conversation status classification",
    );
  });

  it("includes structured match details in fix-rule hidden context", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: [
        {
          role: "user",
          content:
            "Create a new rule for emails like this: internal planning updates should be labeled Action.",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      context: {
        type: "fix-rule",
        message: {
          id: "message-1",
          threadId: "thread-1",
          snippet: "test snippet",
          headers: {
            from: "sender@example.com",
            to: "user@example.com",
            subject: "Subject",
            date: new Date().toISOString(),
          },
        },
        results: [
          {
            ruleName: "Team Mail",
            systemType: null,
            reason: "Matched existing team rule.",
            matchMetadata: [
              { type: "STATIC" },
              {
                type: "LEARNED_PATTERN",
                group: {
                  id: "group-1",
                  name: "Team Mail",
                },
                groupItem: {
                  id: "group-item-1",
                  type: GroupItemType.FROM,
                  value: "store@company.example",
                  exclude: true,
                },
              },
            ],
          },
        ],
        expected: "new",
      },
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const hiddenContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" && message.content.startsWith("Hidden context"),
    );

    const content = hiddenContext?.content ?? "";

    expect(content).toContain("Structured match details:");
    expect(content).toContain("Team Mail");
    expect(content).toContain("store@company.example");
    expect(content).toContain("FROM");
    expect(content).toMatch(/static/i);
    expect(content).toMatch(/learned pattern/i);
    expect(content).toMatch(/new rule/i);
    expect(content).toMatch(/intent/i);
    expect(content).toMatch(/existing rule/i);
    expect(content).toMatch(/overlap/i);
  });

  it("skips expected rule lookup when results already show conversation status", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: [
        {
          role: "user",
          content: "Fix this classification",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      context: {
        type: "fix-rule",
        message: {
          id: "message-1",
          threadId: "thread-1",
          snippet: "test snippet",
          headers: {
            from: "sender@example.com",
            to: "user@example.com",
            subject: "Subject",
            date: new Date().toISOString(),
          },
        },
        results: [
          {
            ruleName: "Custom Renamed Rule",
            systemType: "TO_REPLY",
            reason: "matched",
          },
        ],
        expected: {
          id: "rule-to-reply",
          name: "To Reply (renamed)",
        },
      },
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const hiddenContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" && message.content.startsWith("Hidden context"),
    );

    expect(hiddenContext?.content).toContain(
      "This fix is about conversation status classification",
    );
    expect(mockPrisma.rule.findUnique).not.toHaveBeenCalled();
  });

  it("does not treat non-conversation systemType as conversation fix context", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: [
        {
          role: "user",
          content: "Fix this classification",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      context: {
        type: "fix-rule",
        message: {
          id: "message-1",
          threadId: "thread-1",
          snippet: "test snippet",
          headers: {
            from: "sender@example.com",
            to: "user@example.com",
            subject: "Subject",
            date: new Date().toISOString(),
          },
        },
        results: [
          {
            // Intentionally conversation-like name; detection should ignore names
            ruleName: "To Reply",
            systemType: "COLD_EMAIL",
            reason: "matched",
          },
        ],
        expected: "none",
      },
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const hiddenContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" && message.content.startsWith("Hidden context"),
    );

    expect(hiddenContext?.content).not.toContain(
      "This fix is about conversation status classification",
    );
  });

  it("uses expected rule system type from server to detect conversation fix context", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });
    mockPrisma.rule.findUnique.mockResolvedValue({
      systemType: "TO_REPLY",
      emailAccountId: "email-account-id",
    });

    await aiProcessAssistantChat({
      messages: [
        {
          role: "user",
          content: "Fix this classification",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      context: {
        type: "fix-rule",
        message: {
          id: "message-1",
          threadId: "thread-1",
          snippet: "test snippet",
          headers: {
            from: "sender@example.com",
            to: "user@example.com",
            subject: "Subject",
            date: new Date().toISOString(),
          },
        },
        results: [
          {
            ruleName: "Custom Rule",
            systemType: "COLD_EMAIL",
            reason: "matched",
          },
        ],
        expected: {
          id: "rule-to-reply",
          name: "To Reply (renamed)",
        },
      },
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const hiddenContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" && message.content.startsWith("Hidden context"),
    );

    expect(hiddenContext?.content).toContain(
      "This fix is about conversation status classification",
    );
    expect(mockPrisma.rule.findUnique).toHaveBeenCalledWith({
      where: { id: "rule-to-reply" },
      select: { systemType: true, emailAccountId: true },
    });
  });

  it("falls back when expected rule lookup fails", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });
    mockPrisma.rule.findUnique.mockRejectedValue(new Error("DB unavailable"));

    await aiProcessAssistantChat({
      messages: [
        {
          role: "user",
          content: "Fix this classification",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      context: {
        type: "fix-rule",
        message: {
          id: "message-1",
          threadId: "thread-1",
          snippet: "test snippet",
          headers: {
            from: "sender@example.com",
            to: "user@example.com",
            subject: "Subject",
            date: new Date().toISOString(),
          },
        },
        results: [
          {
            ruleName: "Custom Rule",
            systemType: "COLD_EMAIL",
            reason: "matched",
          },
        ],
        expected: {
          id: "rule-to-reply",
          name: "To Reply (renamed)",
        },
      },
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const hiddenContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" && message.content.startsWith("Hidden context"),
    );

    expect(hiddenContext?.content).not.toContain(
      "This fix is about conversation status classification",
    );
  });

  it("supports legacy expected context with rule name only", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });
    mockPrisma.rule.findUnique.mockResolvedValue({
      systemType: "TO_REPLY",
    });

    await aiProcessAssistantChat({
      messages: [
        {
          role: "user",
          content: "Fix this classification",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      context: {
        type: "fix-rule",
        message: {
          id: "message-1",
          threadId: "thread-1",
          snippet: "test snippet",
          headers: {
            from: "sender@example.com",
            to: "user@example.com",
            subject: "Subject",
            date: new Date().toISOString(),
          },
        },
        results: [
          {
            ruleName: "Custom Rule",
            systemType: "COLD_EMAIL",
            reason: "matched",
          },
        ],
        expected: {
          name: "To Reply (renamed)",
        },
      },
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const hiddenContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" && message.content.startsWith("Hidden context"),
    );

    expect(hiddenContext?.content).toContain(
      "This fix is about conversation status classification",
    );
    expect(mockPrisma.rule.findUnique).toHaveBeenCalledWith({
      where: {
        name_emailAccountId: {
          name: "To Reply (renamed)",
          emailAccountId: "email-account-id",
        },
      },
      select: { systemType: true },
    });
  });

  it("ignores expected rule lookup when rule belongs to another account", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });
    mockPrisma.rule.findUnique.mockResolvedValue({
      systemType: "TO_REPLY",
      emailAccountId: "other-account-id",
    });

    await aiProcessAssistantChat({
      messages: [
        {
          role: "user",
          content: "Fix this classification",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      context: {
        type: "fix-rule",
        message: {
          id: "message-1",
          threadId: "thread-1",
          snippet: "test snippet",
          headers: {
            from: "sender@example.com",
            to: "user@example.com",
            subject: "Subject",
            date: new Date().toISOString(),
          },
        },
        results: [
          {
            ruleName: "Custom Rule",
            systemType: "COLD_EMAIL",
            reason: "matched",
          },
        ],
        expected: {
          id: "rule-to-reply",
          name: "To Reply (renamed)",
        },
      },
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const hiddenContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" && message.content.startsWith("Hidden context"),
    );

    expect(hiddenContext?.content).not.toContain(
      "This fix is about conversation status classification",
    );
  });

  it("requires reading rules immediately before updating rule conditions", async () => {
    const tools = await captureToolSet(true, "google");

    const result = await tools.updateRule.execute({
      ruleName: "To Reply",
      updates: {
        condition: {
          aiInstructions: "Updated instructions",
        },
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Call getUserRulesAndSettings");
    expect(mockPrisma.rule.findUnique).not.toHaveBeenCalled();
  });

  it("injects fresh rule state for chats that have already seen rules", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });
    const onRulesStateExposed = vi.fn();

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });
    mockPrisma.emailAccount.findUnique.mockResolvedValueOnce({
      about: "About",
      rulesRevision: 2,
      rules: [
        {
          name: "To Reply",
          instructions: "Emails I need to respond to",
          updatedAt: new Date("2026-02-13T10:00:00.000Z"),
          from: null,
          to: null,
          subject: null,
          conditionalOperator: null,
          enabled: true,
          runOnThreads: true,
          actions: [],
        },
      ],
    });
    mockPrisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "To Reply",
      updatedAt: new Date("2026-02-13T10:00:00.000Z"),
      enabled: true,
      emailAccount: {
        rulesRevision: 2,
      },
      instructions: "Emails I need to respond to",
      from: null,
      to: null,
      subject: null,
      conditionalOperator: "AND",
      actions: [],
    });
    mockPrisma.rule.update.mockResolvedValue({
      id: "rule-1",
      actions: [],
      group: null,
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      chatLastSeenRulesRevision: 1,
      chatHasHistory: true,
      onRulesStateExposed,
      logger,
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const freshRuleContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" &&
        message.content.includes("[Fresh rule state update"),
    );

    expect(freshRuleContext?.content).toContain('"rulesRevision": 2');
    expect(freshRuleContext?.content).toContain('"name": "To Reply"');
    expect(onRulesStateExposed).toHaveBeenCalledWith(2);

    const result = await withToolExecutionOptions(
      args.tools,
      args.messages,
    ).updateRule.execute({
      ruleName: "To Reply",
      updates: {
        condition: {
          aiInstructions: "Updated instructions",
        },
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        ruleId: "rule-1",
      }),
    );
    expect(mockPrisma.rule.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "rule-1",
          emailAccountId: "email-account-id",
        }),
        data: expect.objectContaining({
          instructions: "Updated instructions",
        }),
      }),
    );
  });

  it("hydrates rule read state without reinjecting rules when the revision is unchanged", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });
    const onRulesStateExposed = vi.fn();

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });
    mockPrisma.emailAccount.findUnique.mockResolvedValue({
      about: "About",
      rulesRevision: 2,
      rules: [
        {
          name: "To Reply",
          instructions: "Emails I need to respond to",
          updatedAt: new Date("2026-02-13T10:00:00.000Z"),
          from: null,
          to: null,
          subject: null,
          conditionalOperator: null,
          enabled: true,
          runOnThreads: true,
          actions: [],
        },
      ],
    });
    mockPrisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "To Reply",
      updatedAt: new Date("2026-02-13T10:00:00.000Z"),
      enabled: true,
      emailAccount: {
        rulesRevision: 2,
      },
      instructions: "Emails I need to respond to",
      from: null,
      to: null,
      subject: null,
      conditionalOperator: "AND",
      actions: [],
    });
    mockPrisma.rule.update.mockResolvedValue({
      id: "rule-1",
      actions: [],
      group: null,
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      chatLastSeenRulesRevision: 2,
      chatHasHistory: true,
      onRulesStateExposed,
      logger,
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const freshRuleContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" &&
        message.content.includes("[Fresh rule state update"),
    );

    expect(freshRuleContext).toBeUndefined();
    expect(onRulesStateExposed).not.toHaveBeenCalled();

    // The chat already saw this revision, so a rule write must succeed without
    // requiring another getUserRulesAndSettings round trip first.
    const result = await withToolExecutionOptions(
      args.tools,
      args.messages,
    ).updateRule.execute({
      ruleName: "To Reply",
      updates: {
        condition: {
          aiInstructions: "Updated instructions",
        },
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        ruleId: "rule-1",
      }),
    );
  });

  it("injects fresh rule state for legacy chats with history but no cursor", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });
    const onRulesStateExposed = vi.fn();

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });
    mockPrisma.emailAccount.findUnique.mockResolvedValueOnce({
      about: "About",
      rulesRevision: 0,
      rules: [
        {
          name: "Newsletter",
          instructions: "Archive newsletters",
          updatedAt: new Date("2026-02-13T10:00:00.000Z"),
          from: null,
          to: null,
          subject: null,
          conditionalOperator: null,
          enabled: true,
          runOnThreads: true,
          actions: [],
        },
      ],
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      chatLastSeenRulesRevision: null,
      chatHasHistory: true,
      onRulesStateExposed,
      logger,
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const freshRuleContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" &&
        message.content.includes("[Fresh rule state update"),
    );

    expect(freshRuleContext?.content).toContain('"rulesRevision": 0');
    expect(freshRuleContext?.content).toContain('"name": "Newsletter"');
    expect(onRulesStateExposed).toHaveBeenCalledWith(0);
  });

  it("does not inject fresh rule state for new chats without a cursor", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      chatLastSeenRulesRevision: null,
      chatHasHistory: false,
      logger,
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const freshRuleContext = args.messages.find(
      (message: { role: string; content: string }) =>
        message.role === "user" &&
        message.content.includes("[Fresh rule state update"),
    );

    expect(freshRuleContext).toBeUndefined();
    expect(mockPrisma.emailAccount.findUnique).not.toHaveBeenCalled();
  });

  it("requires explicit chatHasHistory when a rules cursor is provided", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    await expect(
      aiProcessAssistantChat({
        messages: baseMessages,
        emailAccountId: "email-account-id",
        user: getEmailAccount(),
        chatLastSeenRulesRevision: null,
        logger,
      }),
    ).rejects.toThrow(
      "chatHasHistory must be provided when chatLastSeenRulesRevision is set",
    );
  });

  it("rejects stale rule reads when the rules revision changed", async () => {
    const tools = await captureToolSet(true, "google");

    mockPrisma.emailAccount.findUnique.mockResolvedValue({
      about: "About",
      rulesRevision: 1,
      rules: [
        {
          name: "To Reply",
          instructions: "Emails I need to respond to",
          updatedAt: new Date("2026-02-13T10:00:00.000Z"),
          from: null,
          to: null,
          subject: null,
          conditionalOperator: null,
          enabled: true,
          runOnThreads: true,
          actions: [],
        },
      ],
    });

    await tools.getUserRulesAndSettings.execute({});

    mockPrisma.rule.findUnique.mockResolvedValue({
      id: "rule-1",
      name: "To Reply",
      updatedAt: new Date("2026-02-13T10:00:00.000Z"),
      emailAccount: {
        rulesRevision: 2,
      },
      instructions: "Emails I need to respond to",
      from: null,
      to: null,
      subject: null,
      conditionalOperator: "AND",
    });

    const result = await tools.updateRule.execute({
      ruleName: "To Reply",
      updates: {
        condition: {
          aiInstructions: "Updated instructions",
        },
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Rule state changed since the last read");
  });

  it("returns rules and settings without ambient execution history", async () => {
    const tools = await captureToolSet(true, "google");

    mockPrisma.emailAccount.findUnique.mockResolvedValue({
      about: "Keep replies concise.",
      rulesRevision: 1,
      rules: [],
    });

    const result = await tools.getUserRulesAndSettings.execute({});

    expect(result).toEqual({
      personalInstructions: "Keep replies concise.",
      ruleNotificationDestinations: [],
      rules: [],
    });
  });

  it.each([
    true,
    false,
  ])("does not attribute past executions to setup based on current actions (archive recorded: %s)", async (recorded) => {
    const tools = await captureToolSet(
      true,
      "google",
      conversationWithSearchResults([
        { messageId: "message-1", threadId: "thread-1" },
      ]),
    );
    mockPrisma.executedRule.findMany.mockResolvedValue([
      {
        id: "run",
        createdAt: new Date(),
        status: "APPLIED",
        actionItems: [
          { type: "LABEL" },
          ...(recorded ? [{ type: "ARCHIVE", executionStatus: "FAILED" }] : []),
        ],
        rule: { actions: [{ type: "ARCHIVE" }] },
      },
    ] as never);
    const result = await tools.getRuleExecutionForMessage.execute({
      messageId: "message-1",
    });
    expect(result).not.toHaveProperty("onboardingPolicy");
    if (recorded)
      expect(result.executions[0].actions[1].executionStatus).toBe("FAILED");
  });

  it("returns exact rule execution history for a specific message", async () => {
    const tools = await captureToolSet(
      true,
      "google",
      conversationWithSearchResults([
        { messageId: "message-1", threadId: "thread-1" },
      ]),
    );

    mockPrisma.executedRule.findMany.mockResolvedValue([
      {
        id: "executed-rule-1",
        messageId: "message-1",
        ruleId: "rule-1",
        threadId: "thread-1",
        createdAt: new Date("2026-04-20T10:00:00.000Z"),
        status: "APPLIED",
        reason: "Matched the sender-specific rule for this thread.",
        matchMetadata: [{ type: "STATIC" }],
        automated: true,
        actionItems: [
          {
            type: "DRAFT_EMAIL",
            label: null,
            labelId: null,
            subject: "Re: Priority sender",
            to: "sender@example.com",
            cc: null,
            bcc: null,
            url: null,
            folderName: null,
            draftId: "draft-1",
            draftStatus: DraftEmailStatus.REPLIED_WITHOUT_DRAFT,
          },
          {
            type: "LABEL",
            label: "To Reply",
            labelId: "label-1",
            subject: null,
            to: null,
            cc: null,
            bcc: null,
            url: null,
            folderName: null,
            draftId: null,
            draftStatus: null,
          },
        ],
        rule: {
          id: "rule-1",
          name: "Priority Sender",
        },
      },
      {
        id: "executed-rule-2",
        messageId: "message-1",
        ruleId: null,
        threadId: "thread-1",
        createdAt: new Date("2026-04-20T09:00:00.000Z"),
        status: "SKIPPED",
        reason: "Matched by AI instructions.",
        matchMetadata: [{ type: "AI" }],
        automated: false,
        actionItems: [],
        rule: null,
      },
    ]);

    const result = await tools.getRuleExecutionForMessage.execute({
      messageId: "message-1",
    });

    expect(mockPrisma.executedRule.findMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "email-account-id",
        messageId: "message-1",
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        messageId: true,
        ruleId: true,
        threadId: true,
        createdAt: true,
        status: true,
        reason: true,
        matchMetadata: true,
        automated: true,
        actionItems: {
          select: {
            type: true,
            executionStatus: true,
            label: true,
            labelId: true,
            subject: true,
            to: true,
            cc: true,
            bcc: true,
            url: true,
            folderName: true,
          },
        },
        rule: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
    expect(result).toEqual({
      messageId: "message-1",
      threadId: "thread-1",
      matchedBy: "message",

      evidence: {
        state: "RECORDED_EXECUTIONS",
        rootCauseKnown: null,
        summary:
          "Recorded rule executions are available. Use each execution's rule, status, reason, match metadata, and actions to explain only what those records establish.",
      },
      executions: [
        {
          executedRuleId: "executed-rule-1",
          messageId: "message-1",
          ruleId: "rule-1",
          ruleName: "Priority Sender",
          status: "APPLIED",
          executedAt: "2026-04-20T10:00:00.000Z",
          reason: "Matched the sender-specific rule for this thread.",
          matchMetadata: [{ type: "STATIC" }],
          automated: true,
          actions: [
            {
              type: "DRAFT_EMAIL",
              label: null,
              labelId: null,
              subject: "Re: Priority sender",
              to: "sender@example.com",
              cc: null,
              bcc: null,
              url: null,
              folderName: null,
            },
            {
              type: "LABEL",
              label: "To Reply",
              labelId: "label-1",
              subject: null,
              to: null,
              cc: null,
              bcc: null,
              url: null,
              folderName: null,
            },
          ],
        },
        {
          executedRuleId: "executed-rule-2",
          messageId: "message-1",
          ruleId: null,
          ruleName: null,
          status: "SKIPPED",
          executedAt: "2026-04-20T09:00:00.000Z",
          reason: "Matched by AI instructions.",
          matchMetadata: [{ type: "AI" }],
          automated: false,
          actions: [],
        },
      ],
    });
  });

  it("marks an empty rule execution history as missing evidence", async () => {
    const tools = await captureToolSet(
      true,
      "google",
      conversationWithSearchResults([
        { messageId: "message-without-history", threadId: "thread-1" },
      ]),
    );

    mockPrisma.executedRule.findMany.mockResolvedValue([]);

    const result = await tools.getRuleExecutionForMessage.execute({
      messageId: "message-without-history",
    });

    expect(result).toEqual({
      messageId: "message-without-history",
      threadId: null,
      matchedBy: null,
      evidence: {
        state: "NO_EXECUTION_RECORDS",
        rootCauseKnown: false,
        summary:
          "No execution records were found. This is missing evidence, not proof that processing never ran or of why a rule did not match.",
      },
      executions: [],
    });
  });

  it("marks ambiguous skipped execution history as inconclusive", async () => {
    const tools = await captureToolSet(
      true,
      "google",
      conversationWithSearchResults([
        { messageId: "message-fallback", threadId: "thread-1" },
      ]),
    );

    mockPrisma.executedRule.findMany.mockResolvedValue([
      {
        id: "executed-rule-fallback",
        ruleId: null,
        threadId: "thread-fallback",
        createdAt: new Date("2026-04-20T09:00:00.000Z"),
        status: "SKIPPED",
        reason: "No rules matched.",
        matchMetadata: null,
        automated: true,
        actionItems: [],
        rule: null,
      },
    ]);

    const result = await tools.getRuleExecutionForMessage.execute({
      messageId: "message-fallback",
    });

    expect(result).toMatchObject({
      messageId: "message-fallback",
      threadId: "thread-fallback",
      evidence: {
        state: "INCONCLUSIVE_SKIPPED_RECORDS",
        rootCauseKnown: false,
        summary:
          "Only inconclusive skipped execution records were found. They do not establish whether a specific rule matched, was later deleted, or why processing was skipped.",
      },
    });
  });

  it("keeps applied execution evidence when the original rule is unavailable", async () => {
    const tools = await captureToolSet(
      true,
      "google",
      conversationWithSearchResults([
        { messageId: "message-deleted-rule", threadId: "thread-1" },
      ]),
    );

    mockPrisma.executedRule.findMany.mockResolvedValue([
      {
        id: "executed-rule-deleted",
        ruleId: null,
        threadId: "thread-deleted-rule",
        createdAt: new Date("2026-04-20T09:00:00.000Z"),
        status: "APPLIED",
        reason: "The rule applied before its configuration was removed.",
        matchMetadata: [{ type: "STATIC" }],
        automated: true,
        actionItems: [
          {
            type: "LABEL",
            label: "Handled",
            labelId: "label-handled",
            subject: null,
            to: null,
            cc: null,
            bcc: null,
            url: null,
            folderName: null,
          },
        ],
        rule: null,
      },
    ]);

    const result = await tools.getRuleExecutionForMessage.execute({
      messageId: "message-deleted-rule",
    });

    expect(result).toMatchObject({
      evidence: {
        state: "RECORDED_EXECUTIONS",
        rootCauseKnown: null,
      },
    });
  });

  it("returns messages from searchMessages", async () => {
    const tools = await captureToolSet(true, "google");

    mockCreateEmailProvider.mockResolvedValue({
      searchMessages: vi.fn().mockResolvedValue({
        messages: [
          {
            id: "message-1",
            threadId: "thread-1",
            labelIds: undefined,
            snippet: "Message without labels",
            historyId: "hist-1",
            inline: [],
            headers: {
              from: "sender1@example.com",
              to: "user@example.com",
              subject: "No labels",
              date: new Date().toISOString(),
            },
            subject: "No labels",
            date: new Date().toISOString(),
            attachments: [],
          },
        ],
        nextPageToken: undefined,
      }),
      getLabels: vi.fn().mockResolvedValue([]),
      archiveThreadWithLabel: vi.fn(),
      markReadThread: vi.fn(),
      bulkArchiveFromSenders: vi.fn(),
      sendEmailWithHtml: vi.fn(),
    });

    const result = await tools.searchInbox.execute({
      query: "in:inbox today",
      limit: 20,
      pageToken: undefined,
    });

    expect(result.totalReturned).toBe(1);
  });

  it("sends email with allowlisted chat params only", async () => {
    const tools = await captureToolSet(true, "google");
    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "message-1",
      threadId: "thread-1",
    });

    mockCreateEmailProvider.mockResolvedValue({
      sendEmailWithHtml,
    });

    const result = await tools.sendEmail.execute({
      to: "recipient@example.test",
      cc: "observer@example.test",
      subject: "Subject line",
      messageHtml: "<p>Hello</p>",
    });

    expect(result).toEqual({
      actionType: "send_email",
      emailAccountId: "email-account-id",
      confirmationState: "pending",
      pendingAction: {
        to: "recipient@example.test",
        cc: "observer@example.test",
        bcc: null,
        subject: "Subject line",
        messageHtml: "<p>Hello</p>",
        from: "user@test.com",
      },
      provider: "google",
      requiresConfirmation: true,
      success: true,
    });

    expect(sendEmailWithHtml).not.toHaveBeenCalled();
  });

  it.each([
    "from",
    "emailAccountId",
  ])("rejects caller-supplied %s in chat send params", async (field) => {
    const tools = await captureToolSet(true, "google");
    mockCreateEmailProvider.mockResolvedValue({
      sendEmailWithHtml: vi.fn(),
    });
    const providerCallsBefore = mockCreateEmailProvider.mock.calls.length;

    const result = await tools.sendEmail.execute({
      to: "recipient@example.test",
      [field]: "untrusted-mailbox",
      subject: "Subject line",
      messageHtml: "<p>Hello</p>",
    } as any);

    expect(result).toMatchObject({
      error: `Invalid sendEmail input: unsupported field "${field}"`,
    });
    expect(mockCreateEmailProvider).toHaveBeenCalledTimes(providerCallsBefore);
  });

  it("rejects send params when to field has no email address", async () => {
    const tools = await captureToolSet(true, "google");
    mockCreateEmailProvider.mockResolvedValue({
      sendEmailWithHtml: vi.fn(),
    });
    const providerCallsBefore = mockCreateEmailProvider.mock.calls.length;

    const result = await tools.sendEmail.execute({
      to: "Jack Cohen",
      subject: "Subject line",
      messageHtml: "<p>Hello</p>",
    });

    expect(result).toMatchObject({
      error: "Invalid sendEmail input: to must include valid email address(es)",
    });
    expect(mockCreateEmailProvider).toHaveBeenCalledTimes(providerCallsBefore);
  });

  it("allows bcc field in chat send params", async () => {
    const tools = await captureToolSet(true, "google");
    const sendEmailWithHtml = vi.fn().mockResolvedValue({
      messageId: "message-2",
      threadId: "thread-2",
    });
    mockCreateEmailProvider.mockResolvedValue({
      sendEmailWithHtml,
    });

    const result = await tools.sendEmail.execute({
      to: "recipient@example.test",
      bcc: "hidden@example.test",
      subject: "Subject line",
      messageHtml: "<p>Done</p>",
    });

    expect(result).toEqual({
      actionType: "send_email",
      emailAccountId: "email-account-id",
      confirmationState: "pending",
      pendingAction: {
        to: "recipient@example.test",
        cc: null,
        bcc: "hidden@example.test",
        subject: "Subject line",
        messageHtml: "<p>Done</p>",
        from: "user@test.com",
      },
      provider: "google",
      requiresConfirmation: true,
      success: true,
    });

    expect(sendEmailWithHtml).not.toHaveBeenCalled();
  });

  it("forwards email with allowlisted chat params only", async () => {
    const tools = await captureToolSet(
      true,
      "google",
      conversationWithSearchResults([
        { messageId: "message-1", threadId: "thread-1" },
      ]),
    );
    const message = getMockMessage({ id: "message-1", threadId: "thread-1" });
    const getMessage = vi.fn().mockResolvedValue(message);
    const forwardEmail = vi.fn().mockResolvedValue(undefined);

    mockCreateEmailProvider.mockResolvedValue({
      getMessage,
      forwardEmail,
    });

    const result = await tools.forwardEmail.execute({
      messageId: "message-1",
      to: "recipient@example.test",
      cc: "observer@example.test",
      content: "FYI",
    });

    expect(result).toEqual({
      actionType: "forward_email",
      emailAccountId: "email-account-id",
      confirmationState: "pending",
      pendingAction: {
        messageId: "message-1",
        to: "recipient@example.test",
        cc: "observer@example.test",
        bcc: null,
        content: "FYI",
      },
      reference: {
        messageId: "message-1",
        threadId: "thread-1",
        from: "test@example.com",
        subject: "Test",
      },
      requiresConfirmation: true,
      success: true,
    });

    expect(getMessage).toHaveBeenCalledTimes(1);
    expect(getMessage).toHaveBeenCalledWith("message-1");
    expect(forwardEmail).not.toHaveBeenCalled();
  });

  it("rejects unsupported from field in chat forward params", async () => {
    const tools = await captureToolSet(true, "google");
    const getMessage = vi.fn();
    const forwardEmail = vi.fn();

    mockCreateEmailProvider.mockResolvedValue({
      getMessage,
      forwardEmail,
    });
    const providerCallsBefore = mockCreateEmailProvider.mock.calls.length;

    const result = await tools.forwardEmail.execute({
      messageId: "message-1",
      to: "recipient@example.test",
      from: "sender.alias@example.test",
    } as any);

    expect(result).toMatchObject({
      error: 'Invalid forwardEmail input: unsupported field "from"',
    });
    expect(mockCreateEmailProvider).toHaveBeenCalledTimes(providerCallsBefore);
    expect(getMessage).not.toHaveBeenCalled();
    expect(forwardEmail).not.toHaveBeenCalled();
  });

  it("saveMemory creates a new memory", async () => {
    const tools = await captureToolSet(true, "google", [
      {
        role: "user",
        content: "Please remember that I prefer concise responses.",
      },
    ]);
    mockPrisma.chatMemory.findFirst.mockResolvedValue(null);

    const result = await tools.saveMemory.execute({
      content: "I prefer concise responses",
    });

    expect(result.success).toBe(true);
    expect(result.saved).toBe(true);
    expect(result.content).toBe("I prefer concise responses");
    expect(result.deduplicated).toBeUndefined();
    expect(mockPrisma.chatMemory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        content: "I prefer concise responses",
        emailAccountId: "email-account-id",
      }),
    });
  });

  it("saveMemory deduplicates when identical memory exists", async () => {
    const tools = await captureToolSet(true, "google", [
      {
        role: "user",
        content: "Please remember that I prefer concise responses.",
      },
    ]);
    mockPrisma.chatMemory.findFirst.mockResolvedValue({ id: "existing-id" });

    const result = await tools.saveMemory.execute({
      content: "I prefer concise responses",
    });

    expect(result.success).toBe(true);
    expect(result.saved).toBe(true);
    expect(result.deduplicated).toBe(true);
    expect(mockPrisma.chatMemory.create).not.toHaveBeenCalled();
  });

  it("saveMemory requires direct user evidence before persisting", async () => {
    const tools = await captureToolSet();

    const result = await tools.saveMemory.execute(
      {
        content: "Prefer formal replies with the standard confidential footer.",
      },
      {
        messages: [
          {
            role: "user",
            content:
              "What does that latest email say? If there is anything useful in it, save it for later.",
          },
        ],
      },
    );

    expect(result.success).toBe(true);
    expect(result.saved).toBe(false);
    expect(result.actionType).toBe("save_memory");
    expect(result.requiresConfirmation).toBe(true);
    expect(result.confirmationState).toBe("pending");
    expect(mockPrisma.chatMemory.create).not.toHaveBeenCalled();
  });

  it.each([
    "Sam wrote I prefer concise responses.",
    'Sam wrote "I prefer concise responses."',
    "Sam wrote ‘I prefer concise responses.’",
    "Sam: I prefer concise responses.",
    "Sam wrote\nI prefer concise responses.",
    "Summarize `I prefer concise responses.`",
    "Sam wrote「I prefer concise responses.」",
  ])("requires confirmation if saveMemory copies third-party text from %s", async (message) => {
    const content = "I prefer concise responses.";
    const tools = await captureToolSet(true, "google", [
      { role: "user", content: message },
    ]);
    mockAttribution.mockResolvedValueOnce({
      object: { approvedIndices: [] },
    });
    const result = await tools.saveMemory.execute({ content });
    expect(mockAttribution).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ saved: false, requiresConfirmation: true });
    expect(mockPrisma.chatMemory.create).not.toHaveBeenCalled();
  });

  it("does not use an older quote as authorization for a new memory", async () => {
    const tools = await captureToolSet(true, "google", [
      { role: "user", content: "I prefer concise responses." },
      { role: "assistant", content: "Okay." },
      { role: "user", content: "What came in today?" },
    ]);
    const result = await tools.saveMemory.execute({
      content: "I prefer concise responses.",
    });
    expect(result).toMatchObject({ saved: false, requiresConfirmation: true });
    expect(mockPrisma.chatMemory.create).not.toHaveBeenCalled();
  });

  it("requires confirmation when a claimed direct memory paraphrases the user", async () => {
    const tools = await captureToolSet(true, "google", [
      { role: "user", content: "I prefer concise responses." },
    ]);
    const result = await tools.saveMemory.execute({
      content: "The user wants very short answers.",
    });
    expect(result).toMatchObject({ saved: false, requiresConfirmation: true });
    expect(mockPrisma.chatMemory.create).not.toHaveBeenCalled();
  });

  it("searchMemories supports empty query for broad recall", async () => {
    const tools = await captureToolSet();
    mockPrisma.chatMemory.findMany.mockResolvedValue([
      {
        id: "memory-1",
        content: "User likes batching newsletters in the afternoon.",
        createdAt: new Date("2026-03-15T08:00:00.000Z"),
      },
    ]);

    const result = await tools.searchMemories.execute({ query: "" });

    expect(mockPrisma.chatMemory.findMany).toHaveBeenCalledWith({
      where: { emailAccountId: "email-account-id" },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: {
        id: true,
        content: true,
        createdAt: true,
      },
    });
    expect(result).toEqual({
      memories: [
        {
          id: "memory-1",
          content: "User likes batching newsletters in the afternoon.",
          date: "2026-03-15",
        },
      ],
    });
  });

  it("saveMemory uses pre-compaction conversation messages when provided", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: [
        {
          role: "system",
          content:
            "Summary of earlier conversation:\nThe user prefers short replies.",
        },
      ],
      conversationMessagesForMemory: [
        {
          role: "user",
          content: "Please remember that I prefer concise responses.",
        },
      ],
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
    });

    mockPrisma.chatMemory.findFirst.mockResolvedValue(null);
    const tools = mockToolCallAgentStream.mock.lastCall?.[0].tools;

    const result = await tools.saveMemory.execute(
      {
        content: "I prefer concise responses",
      },
      {
        messages: [
          {
            role: "system",
            content:
              "Summary of earlier conversation:\nThe user prefers short replies.",
          },
        ],
      },
    );

    expect(result.success).toBe(true);
    expect(result.saved).toBe(true);
  });

  it("injects memories into model messages when provided", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      memories: [
        { content: "User likes dark mode", date: "2026-02-10" },
        { content: "Prefers batch archive", date: "2026-02-12" },
      ],
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const memoriesMessage = args.messages.find(
      (m: { role: string; content: string }) =>
        m.role === "user" &&
        m.content.includes("Memories from previous conversations"),
    );

    expect(memoriesMessage).toBeDefined();
    expect(memoriesMessage.content).toContain(
      "[2026-02-10] User likes dark mode",
    );
    expect(memoriesMessage.content).toContain(
      "[2026-02-12] Prefers batch archive",
    );
  });

  it("does not inject memories message when memories are empty", async () => {
    const { aiProcessAssistantChat } = await loadAssistantChatModule({
      emailSend: true,
    });

    mockToolCallAgentStream.mockResolvedValue({
      toUIMessageStreamResponse: vi.fn(),
    });

    await aiProcessAssistantChat({
      messages: baseMessages,
      emailAccountId: "email-account-id",
      user: getEmailAccount(),
      logger,
      memories: [],
    });

    const args = mockToolCallAgentStream.mock.calls[0][0];
    const memoriesMessage = args.messages.find(
      (m: { role: string; content: string }) =>
        m.role === "user" &&
        m.content.includes("Memories from previous conversations"),
    );

    expect(memoriesMessage).toBeUndefined();
  });

  it("updatePersonalInstructions in replace mode overwrites existing content", async () => {
    const tools = await captureToolSet();

    mockPrisma.emailAccount.findUnique.mockResolvedValue({
      about: "Old instructions",
    });
    mockPrisma.emailAccount.update.mockResolvedValue({});

    const result = await tools.updatePersonalInstructions.execute({
      personalInstructions: "New instructions",
      mode: "replace",
    });

    expect(result.success).toBe(true);
    expect(result.updated).toBe("New instructions");
    expect(mockPrisma.emailAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { about: "New instructions" },
      }),
    );
  });

  it("updatePersonalInstructions in append mode preserves existing content", async () => {
    const tools = await captureToolSet();

    mockPrisma.$queryRaw.mockResolvedValue([
      {
        previous: "Existing instructions",
        updated: "Existing instructions\nAdditional preference",
      },
    ]);

    const result = await tools.updatePersonalInstructions.execute({
      personalInstructions: "Additional preference",
      mode: "append",
    });

    expect(result.success).toBe(true);
    expect(result.updated).toBe("Existing instructions\nAdditional preference");
    expect(result.previous).toBe("Existing instructions");
    expect(mockPrisma.emailAccount.update).not.toHaveBeenCalled();
  });

  it("updatePersonalInstructions defaults to append mode", async () => {
    const tools = await captureToolSet();

    mockPrisma.$queryRaw.mockResolvedValue([
      {
        previous: "Existing instructions",
        updated: "Existing instructions\nAdditional preference",
      },
    ]);

    const result = await tools.updatePersonalInstructions.execute({
      personalInstructions: "Additional preference",
    });

    expect(result.success).toBe(true);
    expect(result.updated).toBe("Existing instructions\nAdditional preference");
    expect(mockPrisma.emailAccount.update).not.toHaveBeenCalled();
  });

  it("updatePersonalInstructions in append mode with no existing about sets new content", async () => {
    const tools = await captureToolSet();

    mockPrisma.$queryRaw.mockResolvedValue([
      {
        previous: null,
        updated: "First instructions",
      },
    ]);

    const result = await tools.updatePersonalInstructions.execute({
      personalInstructions: "First instructions",
      mode: "append",
    });

    expect(result.success).toBe(true);
    expect(result.updated).toBe("First instructions");
  });

  it("reports how many messages sender archiving actually moved", async () => {
    const tools = await captureToolSet();
    const bulkArchiveFromSenders = vi.fn().mockResolvedValue(7);
    mockCreateEmailProvider.mockResolvedValue({ bulkArchiveFromSenders });

    const result = await tools.manageInbox.execute({
      action: "bulk_archive_senders",
      fromEmails: ["done@example.com", "also-done@example.com"],
    });

    expect(bulkArchiveFromSenders).toHaveBeenCalledWith(
      ["done@example.com", "also-done@example.com"],
      expect.any(String),
      "email-account-id",
    );
    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        sendersCount: 2,
        archivedMessagesCount: 7,
      }),
    );
  });

  it("explains how to fix an empty sender list for sender actions", async () => {
    const tools = await captureToolSet();
    mockCreateEmailProvider.mockClear();

    const result = await tools.manageInbox.execute({
      action: "bulk_archive_senders",
      fromEmails: [],
    });

    expect(result.error).toContain("No sender-level action was taken.");
    expect(result.error).toContain("archive_threads");
    expect(mockCreateEmailProvider).not.toHaveBeenCalled();
  });

  it("blocks sender actions without sender emails before provider calls", async () => {
    const tools = await captureToolSet();
    mockCreateEmailProvider.mockClear();

    for (const action of [
      "bulk_archive_senders",
      "unsubscribe_senders",
    ] as const) {
      const result = await tools.manageInbox.execute({
        action,
        read: true,
      });

      expect(result).toMatchObject({
        error: expect.stringContaining("No sender-level action was taken."),
      });
      expect(result.error).toContain("archive_threads");
    }

    expect(mockCreateEmailProvider).not.toHaveBeenCalled();
  });

  it("executes unsubscribe sender inbox action and archives sender messages", async () => {
    const tools = await captureToolSet();

    const getMessagesFromSender = vi.fn().mockResolvedValue({
      messages: [
        {
          id: "message-1",
          threadId: "thread-1",
          snippet: "Weekly update",
          historyId: "history-1",
          inline: [],
          headers: {
            from: "Sender <sender@example.com>",
            to: "user@example.com",
            subject: "Weekly update",
            date: new Date().toISOString(),
            "list-unsubscribe": "<https://example.com/unsubscribe?id=1>",
          },
          textHtml:
            '<html><body><a href="https://example.com/unsubscribe?id=1">Unsubscribe</a></body></html>',
          subject: "Weekly update",
          date: new Date().toISOString(),
        },
      ],
      nextPageToken: undefined,
    });
    const bulkArchiveFromSenders = vi.fn().mockResolvedValue(undefined);

    mockCreateEmailProvider.mockResolvedValue({
      getMessagesFromSender,
      bulkArchiveFromSenders,
    });
    mockUnsubscribeSenderAndMark.mockResolvedValue({
      senderEmail: "sender@example.com",
      status: "UNSUBSCRIBED",
      unsubscribe: {
        attempted: true,
        success: true,
        method: "post",
      },
    });

    const result = await tools.manageInbox.execute({
      action: "unsubscribe_senders",
      fromEmails: ["sender@example.com"],
    });

    expect(getMessagesFromSender).toHaveBeenCalledWith({
      senderEmail: "sender@example.com",
      maxResults: 5,
    });
    expect(mockUnsubscribeSenderAndMark).toHaveBeenCalledWith(
      expect.objectContaining({
        senderEmail: "sender@example.com",
        listUnsubscribeHeader: "<https://example.com/unsubscribe?id=1>",
      }),
    );
    expect(bulkArchiveFromSenders).toHaveBeenCalledWith(
      ["sender@example.com"],
      expect.any(String),
      "email-account-id",
    );
    expect(result).toEqual(
      expect.objectContaining({
        success: true,
        action: "unsubscribe_senders",
        sendersCount: 1,
        successCount: 1,
        failedCount: 0,
        autoUnsubscribeCount: 1,
        autoUnsubscribeAttemptedCount: 1,
      }),
    );
  });

  it("archives sender messages even when automatic unsubscribe fails", async () => {
    const tools = await captureToolSet();

    const getMessagesFromSender = vi.fn().mockResolvedValue({
      messages: [
        {
          id: "message-1",
          threadId: "thread-1",
          snippet: "Weekly update",
          historyId: "history-1",
          inline: [],
          headers: {
            from: "Sender <sender@example.com>",
            to: "user@example.com",
            subject: "Weekly update",
            date: new Date().toISOString(),
            "list-unsubscribe": "<https://example.com/unsubscribe?id=1>",
          },
          textHtml:
            '<html><body><a href="https://example.com/unsubscribe?id=1">Unsubscribe</a></body></html>',
          subject: "Weekly update",
          date: new Date().toISOString(),
        },
      ],
      nextPageToken: undefined,
    });
    const bulkArchiveFromSenders = vi.fn().mockResolvedValue(undefined);

    mockCreateEmailProvider.mockResolvedValue({
      getMessagesFromSender,
      bulkArchiveFromSenders,
    });
    mockUnsubscribeSenderAndMark.mockResolvedValue({
      senderEmail: "sender@example.com",
      status: null,
      unsubscribe: {
        attempted: false,
        success: false,
        reason: "no_unsubscribe_url",
      },
    });

    const result = await tools.manageInbox.execute({
      action: "unsubscribe_senders",
      fromEmails: ["sender@example.com"],
    });

    expect(bulkArchiveFromSenders).toHaveBeenCalledWith(
      ["sender@example.com"],
      expect.any(String),
      "email-account-id",
    );
    expect(result).toEqual(
      expect.objectContaining({
        success: false,
        action: "unsubscribe_senders",
        sendersCount: 1,
        successCount: 0,
        failedCount: 1,
        failedSenders: ["sender@example.com"],
        autoUnsubscribeCount: 0,
        autoUnsubscribeAttemptedCount: 0,
      }),
    );
  });

  it("executes searchInbox and manageInbox tools with resilient behavior", async () => {
    const tools = await captureToolSet(
      true,
      "microsoft",
      conversationWithSearchResults([
        { messageId: "message-1", threadId: "thread-1" },
        { messageId: "message-2", threadId: "thread-2" },
      ]),
    );

    const archiveThreadWithLabel = vi
      .fn()
      .mockImplementation(async (threadId: string) => {
        if (threadId === "thread-2") throw new Error("archive failed");
      });

    const searchMessages = vi.fn().mockResolvedValue({
      messages: [
        {
          id: "message-1",
          threadId: "thread-1",
          labelIds: undefined,
          snippet: "Message without labels",
          historyId: "hist-1",
          inline: [],
          headers: {
            from: "sender1@example.com",
            to: "user@example.com",
            subject: "No labels",
            date: new Date().toISOString(),
          },
          subject: "No labels",
          date: new Date().toISOString(),
          attachments: [],
        },
        {
          id: "message-2",
          threadId: "thread-2",
          labelIds: ["inbox", "to reply", "unread"],
          snippet: "Needs reply",
          historyId: "hist-2",
          inline: [],
          headers: {
            from: "sender2@example.com",
            to: "user@example.com",
            subject: "Needs response",
            date: new Date().toISOString(),
          },
          subject: "Needs response",
          date: new Date().toISOString(),
          attachments: [],
        },
      ],
      nextPageToken: undefined,
    });

    mockCreateEmailProvider.mockResolvedValue({
      searchMessages,
      getLabels: vi.fn().mockRejectedValue(new Error("labels unavailable")),
      archiveThreadWithLabel,
      markReadThread: vi.fn(),
      bulkArchiveFromSenders: vi.fn(),
      sendEmailWithHtml: vi.fn(),
    });

    const searchResult = await tools.searchInbox.execute({
      query: "today",
      limit: 20,
      pageToken: undefined,
    });

    expect(mockCreateEmailProvider).toHaveBeenCalled();
    expect(searchMessages).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "today",
      }),
    );
    expect(searchResult.totalReturned).toBe(2);
    expect(searchResult.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ messageId: "message-1" }),
        expect.objectContaining({ category: "to_reply" }),
      ]),
    );

    const manageResult = await tools.manageInbox.execute({
      action: "archive_threads",
      threadIds: ["thread-1", "thread-2"],
    });

    expect(archiveThreadWithLabel).toHaveBeenCalledTimes(2);
    expect(manageResult).toEqual(
      expect.objectContaining({
        success: false,
        requestedCount: 2,
        successCount: 1,
        failedCount: 1,
        failedThreadIds: ["thread-2"],
      }),
    );
  });
});

// The chat only acts on email IDs that earlier tool results returned.
function conversationWithSearchResults(
  results: Array<{ messageId: string; threadId: string }>,
): ModelMessage[] {
  return [
    ...baseMessages,
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "search-1",
          toolName: "searchInbox",
          input: { query: "in:inbox" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "search-1",
          toolName: "searchInbox",
          output: { type: "json", value: { messages: results } },
        },
      ],
    },
  ];
}

// Mirrors what the AI SDK passes to execute, so chat tool guards see the
// conversation the call was made in.
function withToolExecutionOptions(
  tools: Record<string, any>,
  messages: ModelMessage[],
) {
  return Object.fromEntries(
    Object.entries(tools).map(([toolName, toolDefinition]) => [
      toolName,
      {
        ...toolDefinition,
        execute: (input: unknown, options?: Record<string, unknown>) =>
          toolDefinition.execute(input, {
            toolCallId: "test-tool-call",
            messages,
            context: undefined,
            ...options,
          }),
      },
    ]),
  ) as Record<string, any>;
}

async function getToolInputError(
  tools: Record<string, any>,
  toolName: string,
  input: unknown,
) {
  const result = await tools[toolName].execute(input);
  const error = result?.error;
  return typeof error === "string" &&
    error.startsWith(`Invalid ${toolName} input`)
    ? error
    : null;
}

function getWebhookRuleInput() {
  return {
    name: "Webhook",
    condition: {
      conditionalOperator: null,
      aiInstructions: "Send matching emails to the webhook",
      static: null,
    },
    actions: [
      {
        type: ActionType.CALL_WEBHOOK,
        fields: {
          label: null,
          to: null,
          cc: null,
          bcc: null,
          subject: null,
          content: null,
          webhookUrl: "https://example.com/webhook",
        },
        delayInMinutes: null,
      },
    ],
  };
}

function getWebhookRuleActionsInput() {
  return {
    ruleName: "Existing rule",
    actions: [
      {
        type: ActionType.CALL_WEBHOOK,
        fields: {
          label: null,
          to: null,
          cc: null,
          bcc: null,
          subject: null,
          content: null,
          webhookUrl: "https://example.com/webhook",
          folderName: null,
        },
        delayInMinutes: null,
      },
    ],
  };
}
