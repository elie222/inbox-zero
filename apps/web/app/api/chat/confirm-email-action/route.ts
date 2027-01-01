import { NextResponse } from "next/server";
import {
  confirmAssistantBulkInboxActionForAccount,
  confirmAssistantCreateRuleForAccount,
  confirmAssistantDeleteMemoryForAccount,
  confirmAssistantDeleteRuleForAccount,
  confirmAssistantEmailActionForAccount,
  confirmAssistantSaveMemoryForAccount,
  confirmAssistantTrashThreadsForAccount,
  dismissAssistantBulkInboxActionForAccount,
  dismissAssistantTrashThreadsForAccount,
} from "@/utils/actions/assistant-chat-confirmation";
import { confirmAssistantActionRouteBody } from "@/utils/actions/assistant-chat.validation";
import { withEmailAccount } from "@/utils/middleware";
import { getEmailAccountWithAi } from "@/utils/user/get";

export const maxDuration = 120;
const MOBILE_PENDING_ACTION_PERSIST_WAIT_MS = 10_000;

// Shared by web and mobile confirmation cards so long-lived tabs aren't broken
// by Server Action ID skew across deployments.
export const POST = withEmailAccount(
  "chat/confirm-email-action",
  async (request) => {
    const emailAccountId = request.auth.emailAccountId;

    const user = await getEmailAccountWithAi({ emailAccountId });
    if (!user) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    let json: unknown;
    try {
      json = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const { data, error } = confirmAssistantActionRouteBody.safeParse(json);
    if (error) {
      return NextResponse.json({ error: error.issues }, { status: 400 });
    }

    const commonArgs = {
      chatId: data.chatId,
      chatMessageId: data.chatMessageId,
      toolCallId: data.toolCallId,
      waitForPersistence: true,
      persistenceWaitMs: MOBILE_PENDING_ACTION_PERSIST_WAIT_MS,
      emailAccountId,
      logger: request.logger,
    };

    switch (data.actionType) {
      case "send_email":
      case "reply_email":
      case "forward_email": {
        const result = await confirmAssistantEmailActionForAccount({
          ...commonArgs,
          actionType: data.actionType,
          contentOverride: data.contentOverride,
          provider: user.account.provider,
        });
        return NextResponse.json(result);
      }
      case "bulk_inbox_action": {
        const result =
          await confirmAssistantBulkInboxActionForAccount(commonArgs);
        return NextResponse.json(result);
      }
      case "dismiss_bulk_inbox_action": {
        const result = await dismissAssistantBulkInboxActionForAccount({
          chatId: data.chatId,
          chatMessageId: data.chatMessageId,
          toolCallId: data.toolCallId,
          emailAccountId,
          logger: request.logger,
        });
        return NextResponse.json(result);
      }
      case "trash_threads":
      case "delete_drafts": {
        const result = await confirmAssistantTrashThreadsForAccount({
          ...commonArgs,
          expectedActionType: data.actionType,
          provider: user.account.provider,
        });
        return NextResponse.json(result);
      }
      case "dismiss_trash_threads": {
        const result = await dismissAssistantTrashThreadsForAccount({
          chatId: data.chatId,
          chatMessageId: data.chatMessageId,
          toolCallId: data.toolCallId,
          emailAccountId,
          logger: request.logger,
        });
        return NextResponse.json(result);
      }
      case "create_rule": {
        const result = await confirmAssistantCreateRuleForAccount({
          ...commonArgs,
          provider: user.account.provider,
        });
        return NextResponse.json(result);
      }
      case "delete_rule": {
        const result = await confirmAssistantDeleteRuleForAccount(commonArgs);
        return NextResponse.json(result);
      }
      case "save_memory": {
        const result = await confirmAssistantSaveMemoryForAccount(commonArgs);
        return NextResponse.json(result);
      }
      case "delete_memory": {
        const result = await confirmAssistantDeleteMemoryForAccount(commonArgs);
        return NextResponse.json(result);
      }
    }
  },
);
