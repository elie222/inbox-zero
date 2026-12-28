"use client";

import type { ConfirmAssistantActionRouteBody } from "@/utils/actions/assistant-chat.validation";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { captureException } from "@/utils/error";

export type AssistantActionClientResult<T> =
  | { data: T; error?: undefined }
  | { data?: undefined; error: string };

export async function postAssistantConfirmationAction<T>(
  emailAccountId: string,
  body: ConfirmAssistantActionRouteBody,
  fallbackError: string,
): Promise<AssistantActionClientResult<T>> {
  try {
    const response = await fetch("/api/chat/confirm-email-action", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [EMAIL_ACCOUNT_HEADER]: emailAccountId,
      },
      body: JSON.stringify(body),
    });

    const payload = await parseJsonResponse(response);
    if (!response.ok) {
      const serverError = getErrorMessage(payload);
      if (response.status >= 500) {
        captureException(
          new Error(
            serverError ||
              `Assistant confirmation failed with status ${response.status}`,
          ),
          {
            emailAccountId,
            extra: {
              actionType: body.actionType,
              chatId: body.chatId,
              status: response.status,
            },
          },
        );
      }
      return { error: serverError || fallbackError };
    }

    return { data: payload as T };
  } catch (error) {
    captureException(error, {
      emailAccountId,
      extra: { actionType: body.actionType, chatId: body.chatId },
    });
    return { error: fallbackError };
  }
}

export async function cancelBulkInboxActionJobRequest(
  emailAccountId: string,
  jobId: string,
  fallbackError: string,
): Promise<AssistantActionClientResult<{ success: boolean }>> {
  try {
    const response = await fetch(
      `/api/user/bulk-inbox-action/${encodeURIComponent(jobId)}`,
      {
        method: "DELETE",
        headers: {
          [EMAIL_ACCOUNT_HEADER]: emailAccountId,
        },
      },
    );

    const payload = await parseJsonResponse(response);
    if (!response.ok) {
      const serverError = getErrorMessage(payload);
      if (response.status >= 500) {
        captureException(
          new Error(
            serverError ||
              `Bulk inbox action cancel failed with status ${response.status}`,
          ),
          {
            emailAccountId,
            extra: { jobId, status: response.status },
          },
        );
      }
      return { error: serverError || fallbackError };
    }

    return { data: (payload as { success: boolean }) ?? { success: true } };
  } catch (error) {
    captureException(error, {
      emailAccountId,
      extra: { jobId },
    });
    return { error: fallbackError };
  }
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function getErrorMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const error = (payload as Record<string, unknown>).error;
  if (typeof error === "string" && error.trim()) return error;
  return null;
}
