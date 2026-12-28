import { beforeEach, describe, expect, it, vi } from "vitest";
import { addTestEmailAccountAuth } from "@/__tests__/helpers";
import type { ConfirmAssistantActionRouteBody } from "@/utils/actions/assistant-chat.validation";

const {
  mockConfirmAssistantEmailActionForAccount,
  mockConfirmAssistantBulkInboxActionForAccount,
  mockConfirmAssistantTrashThreadsForAccount,
  mockConfirmAssistantCreateRuleForAccount,
  mockConfirmAssistantDeleteRuleForAccount,
  mockConfirmAssistantSaveMemoryForAccount,
  mockDismissAssistantBulkInboxActionForAccount,
  mockDismissAssistantTrashThreadsForAccount,
  mockGetEmailAccountWithAi,
} = vi.hoisted(() => ({
  mockConfirmAssistantEmailActionForAccount: vi.fn(),
  mockConfirmAssistantBulkInboxActionForAccount: vi.fn(),
  mockConfirmAssistantTrashThreadsForAccount: vi.fn(),
  mockConfirmAssistantCreateRuleForAccount: vi.fn(),
  mockConfirmAssistantDeleteRuleForAccount: vi.fn(),
  mockConfirmAssistantSaveMemoryForAccount: vi.fn(),
  mockDismissAssistantBulkInboxActionForAccount: vi.fn(),
  mockDismissAssistantTrashThreadsForAccount: vi.fn(),
  mockGetEmailAccountWithAi: vi.fn(),
}));

vi.mock("@/utils/middleware", async () => {
  const { createWithEmailAccountTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");

  return createWithEmailAccountTestMiddleware({
    auth: {
      userId: "user-1",
      emailAccountId: "email-account-1",
      email: "user@example.com",
    },
  });
});

vi.mock("@/utils/actions/assistant-chat-confirmation", () => ({
  confirmAssistantEmailActionForAccount:
    mockConfirmAssistantEmailActionForAccount,
  confirmAssistantBulkInboxActionForAccount:
    mockConfirmAssistantBulkInboxActionForAccount,
  confirmAssistantTrashThreadsForAccount:
    mockConfirmAssistantTrashThreadsForAccount,
  confirmAssistantCreateRuleForAccount:
    mockConfirmAssistantCreateRuleForAccount,
  confirmAssistantDeleteRuleForAccount:
    mockConfirmAssistantDeleteRuleForAccount,
  confirmAssistantSaveMemoryForAccount:
    mockConfirmAssistantSaveMemoryForAccount,
  dismissAssistantBulkInboxActionForAccount:
    mockDismissAssistantBulkInboxActionForAccount,
  dismissAssistantTrashThreadsForAccount:
    mockDismissAssistantTrashThreadsForAccount,
}));

vi.mock("@/utils/user/get", () => ({
  getEmailAccountWithAi: mockGetEmailAccountWithAi,
}));

import { POST } from "./route";

function createRequest(body: unknown) {
  return addTestEmailAccountAuth(
    new Request("http://localhost/api/chat/confirm-email-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    {
      auth: {
        userId: "user-1",
        emailAccountId: "email-account-1",
        email: "user@example.com",
      },
    },
  );
}

describe("confirm email action route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEmailAccountWithAi.mockResolvedValue({
      account: { provider: "google" },
    });
  });

  it("returns 400 when the request body is malformed JSON", async () => {
    const request = createRequest("{invalid");

    const response = await POST(request as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid JSON body",
    });
    expect(mockConfirmAssistantEmailActionForAccount).not.toHaveBeenCalled();
  });

  it("confirms a pending email action", async () => {
    const body: ConfirmAssistantActionRouteBody = {
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-1",
      actionType: "reply_email",
      contentOverride: "Updated draft",
    };
    mockConfirmAssistantEmailActionForAccount.mockResolvedValue({
      success: true,
      confirmationState: "confirmed",
      actionType: "reply_email",
    });

    const request = createRequest(body);
    const response = await POST(request as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      confirmationState: "confirmed",
      actionType: "reply_email",
    });
    expect(mockConfirmAssistantEmailActionForAccount).toHaveBeenCalledWith({
      ...body,
      waitForPersistence: true,
      persistenceWaitMs: 10_000,
      emailAccountId: "email-account-1",
      logger: request.logger,
      provider: "google",
    });
  });

  it("confirms a pending bulk inbox action", async () => {
    const body: ConfirmAssistantActionRouteBody = {
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-2",
      actionType: "bulk_inbox_action",
    };
    mockConfirmAssistantBulkInboxActionForAccount.mockResolvedValue({
      success: true,
      confirmationState: "confirmed",
      actionType: "bulk_inbox_action",
      confirmationResult: {
        jobId: "job-1",
        confirmedAt: "2026-12-23T00:00:00.000Z",
      },
    });

    const request = createRequest(body);
    const response = await POST(request as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      confirmationState: "confirmed",
      actionType: "bulk_inbox_action",
    });
    expect(mockConfirmAssistantBulkInboxActionForAccount).toHaveBeenCalledWith({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-2",
      waitForPersistence: true,
      persistenceWaitMs: 10_000,
      emailAccountId: "email-account-1",
      logger: request.logger,
    });
  });

  it("confirms pending trash_threads and delete_drafts actions", async () => {
    for (const actionType of ["trash_threads", "delete_drafts"] as const) {
      mockConfirmAssistantTrashThreadsForAccount.mockResolvedValueOnce({
        success: true,
        confirmationState: "confirmed",
        actionType,
        confirmationResult: {
          successCount: 2,
          failedThreadIds: [],
          confirmedAt: "2026-12-23T00:00:00.000Z",
        },
      });

      const request = createRequest({
        chatId: "chat-1",
        chatMessageId: "message-1",
        toolCallId: `tool-${actionType}`,
        actionType,
      });
      const response = await POST(request as never);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        confirmationState: "confirmed",
        actionType,
      });
      expect(mockConfirmAssistantTrashThreadsForAccount).toHaveBeenCalledWith({
        chatId: "chat-1",
        chatMessageId: "message-1",
        toolCallId: `tool-${actionType}`,
        expectedActionType: actionType,
        waitForPersistence: true,
        persistenceWaitMs: 10_000,
        emailAccountId: "email-account-1",
        provider: "google",
        logger: request.logger,
      });
    }
  });

  it("confirms pending create_rule, delete_rule, and save_memory actions", async () => {
    mockConfirmAssistantCreateRuleForAccount.mockResolvedValue({
      success: true,
      confirmationState: "confirmed",
      actionType: "create_rule",
      ruleId: "rule-1",
    });
    mockConfirmAssistantDeleteRuleForAccount.mockResolvedValue({
      success: true,
      confirmationState: "confirmed",
      actionType: "delete_rule",
      ruleId: "rule-2",
    });
    mockConfirmAssistantSaveMemoryForAccount.mockResolvedValue({
      success: true,
      confirmationState: "confirmed",
      actionType: "save_memory",
      content: "Remember this",
    });

    const createReq = createRequest({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-create",
      actionType: "create_rule",
    });
    expect((await POST(createReq as never)).status).toBe(200);
    expect(mockConfirmAssistantCreateRuleForAccount).toHaveBeenCalledWith({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-create",
      waitForPersistence: true,
      persistenceWaitMs: 10_000,
      emailAccountId: "email-account-1",
      provider: "google",
      logger: createReq.logger,
    });

    const deleteReq = createRequest({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-delete",
      actionType: "delete_rule",
    });
    expect((await POST(deleteReq as never)).status).toBe(200);
    expect(mockConfirmAssistantDeleteRuleForAccount).toHaveBeenCalledWith({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-delete",
      waitForPersistence: true,
      persistenceWaitMs: 10_000,
      emailAccountId: "email-account-1",
      logger: deleteReq.logger,
    });

    const memoryReq = createRequest({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-memory",
      actionType: "save_memory",
    });
    expect((await POST(memoryReq as never)).status).toBe(200);
    expect(mockConfirmAssistantSaveMemoryForAccount).toHaveBeenCalledWith({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-memory",
      waitForPersistence: true,
      persistenceWaitMs: 10_000,
      emailAccountId: "email-account-1",
      logger: memoryReq.logger,
    });
  });

  it("dismisses bulk inbox action and trash threads confirmations", async () => {
    mockDismissAssistantBulkInboxActionForAccount.mockResolvedValue({
      success: true,
      confirmationState: "cancelled",
      actionType: "bulk_inbox_action",
    });
    mockDismissAssistantTrashThreadsForAccount.mockResolvedValue({
      success: true,
      confirmationState: "cancelled",
      actionType: "trash_threads",
    });

    const bulkReq = createRequest({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-bulk-dismiss",
      actionType: "dismiss_bulk_inbox_action",
    });
    expect((await POST(bulkReq as never)).status).toBe(200);
    expect(mockDismissAssistantBulkInboxActionForAccount).toHaveBeenCalledWith({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-bulk-dismiss",
      emailAccountId: "email-account-1",
      logger: bulkReq.logger,
    });

    const trashReq = createRequest({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-trash-dismiss",
      actionType: "dismiss_trash_threads",
    });
    expect((await POST(trashReq as never)).status).toBe(200);
    expect(mockDismissAssistantTrashThreadsForAccount).toHaveBeenCalledWith({
      chatId: "chat-1",
      chatMessageId: "message-1",
      toolCallId: "tool-trash-dismiss",
      emailAccountId: "email-account-1",
      logger: trashReq.logger,
    });
  });
});
