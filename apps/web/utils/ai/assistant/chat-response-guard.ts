import { isToolErrorHiddenFromUser } from "./tool-error-visibility";

const TOOL_FAILURE_WARNING =
  "Some tool calls failed during this request. Review the failed action cards in this message before relying on the summary.";

export function getToolFailureWarning(
  message:
    | {
        parts?: unknown[];
      }
    | null
    | undefined,
) {
  const parts = message?.parts;
  if (!parts?.length) return null;

  const failureMessages: string[] = [];
  let hasVisibleText = false;

  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (
      part.type === "text" &&
      typeof part.text === "string" &&
      part.text.trim().length > 0
    ) {
      hasVisibleText = true;
      continue;
    }
    if (typeof part.type !== "string" || !part.type.startsWith("tool-")) {
      continue;
    }

    const failureMessage = getUserVisibleToolFailureMessage(part.output);
    if (failureMessage) failureMessages.push(failureMessage);
  }

  if (failureMessages.length === 0) return null;
  if (hasVisibleText) return TOOL_FAILURE_WARNING;

  const details = [...new Set(failureMessages)].join(" ");
  return `Some tool calls failed during this request: ${details}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function getUserVisibleToolFailureMessage(output: unknown) {
  if (isToolErrorHiddenFromUser(output)) return null;

  const failureMessage = getToolFailureMessage(output);
  return failureMessage;
}

export function getToolFailureMessage(output: unknown): string | null {
  if (!isRecord(output)) return null;

  if ("error" in output) {
    return toMessageString(output.error);
  }

  if (output.success === false) {
    return (
      toMessageString(output.message) ??
      formatFailedSenderDetails(output.failedSenderDetails) ??
      toMessageString(output.reason) ??
      toMessageString(output.error) ??
      "Operation failed"
    );
  }

  return null;
}

function formatFailedSenderDetails(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null;

  const entries = value
    .map((item) => {
      if (!isRecord(item) || typeof item.senderEmail !== "string") return null;
      const explanation =
        toMessageString(item.detail) ?? toMessageString(item.reason);
      return explanation
        ? `${item.senderEmail}: ${explanation}`
        : item.senderEmail;
    })
    .filter((entry): entry is string => Boolean(entry));

  return entries.length > 0 ? entries.join(" ") : null;
}

function toMessageString(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (
    isRecord(value) &&
    "message" in value &&
    typeof value.message === "string" &&
    value.message.trim().length > 0
  ) {
    return value.message;
  }
  return null;
}
