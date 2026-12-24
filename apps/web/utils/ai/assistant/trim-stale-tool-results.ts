import type {
  AssistantModelMessage,
  JSONValue,
  ModelMessage,
  ToolResultPart,
} from "ai";
import {
  getToolOutputText,
  truncatePromptContent,
} from "@/utils/ai/assistant/compact";

export const RECENT_TOOL_RESULTS_TO_KEEP = 10;
const UNTRIMMED_RESULT_CHAR_BUDGET = 200_000;
const MIN_TRIMMABLE_RESULT_CHARS = 1000;
const STALE_STRING_CHAR_LIMIT = 500;
const TRIMMED_NOTE =
  "Older result shortened to save context. Run the tool again for full details.";

// Long tool loops re-send every earlier result on each step. Once enough
// untrimmed output builds up, older results are reduced to what the model needs
// to keep acting on them (identifiers and headers). The AI SDK carries a
// prepareStep messages override forward, and the trigger only counts results
// that have not been trimmed yet, so the cached prompt prefix changes once per
// batch rather than on every step.
export function trimStaleToolResults(messages: ModelMessage[]) {
  const results = messages.flatMap((message) =>
    message.role === "tool"
      ? message.content.filter((part) => part.type === "tool-result")
      : [],
  );
  const untrimmedChars = results
    .filter(isTrimmable)
    .reduce((total, part) => total + getToolOutputText(part.output).length, 0);
  if (untrimmedChars <= UNTRIMMED_RESULT_CHAR_BUDGET) return messages;

  const staleResults = new Set(
    results.slice(0, -RECENT_TOOL_RESULTS_TO_KEEP).filter(isTrimmable),
  );
  if (staleResults.size === 0) return messages;

  let passedTrimmedResult = false;

  return messages.flatMap((message): ModelMessage[] => {
    if (message.role === "assistant" && passedTrimmedResult) {
      return withoutSignedReasoning(message);
    }
    if (message.role !== "tool") return [message];

    return [
      {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== "tool-result" || !staleResults.has(part))
            return part;

          passedTrimmedResult = true;
          return { ...part, output: trimOutput(part.toolName, part.output) };
        }),
      },
    ];
  });
}

// A reasoning signature is bound to the exact content before it, so signed reasoning that followed a shortened result would be rejected.
function withoutSignedReasoning(
  message: AssistantModelMessage,
): AssistantModelMessage[] {
  if (typeof message.content === "string") return [message];

  const content = message.content.filter(
    (part) => part.type !== "reasoning" || !isSigned(part.providerOptions),
  );
  return content.length > 0 ? [{ ...message, content }] : [];
}

function isSigned(providerOptions: ReasoningPart["providerOptions"]) {
  return SIGNED_REASONING_PROVIDERS.some((provider) => {
    const metadata = providerOptions?.[provider];
    return metadata?.signature != null || metadata?.redactedData != null;
  });
}

const SIGNED_REASONING_PROVIDERS = ["anthropic", "bedrock", "amazonBedrock"];

type ReasoningPart = Extract<
  Exclude<AssistantModelMessage["content"], string>[number],
  { type: "reasoning" }
>;

function isTrimmable(part: ToolResultPart) {
  const { output } = part;
  const canShorten =
    output.type === "text" ||
    output.type === "error-text" ||
    (output.type === "json" &&
      isJsonObject(output.value) &&
      !("trimmedForContext" in output.value));

  return (
    canShorten && getToolOutputText(output).length >= MIN_TRIMMABLE_RESULT_CHARS
  );
}

function trimOutput(
  toolName: string,
  output: ToolResultPart["output"],
): ToolResultPart["output"] {
  if (output.type === "text" || output.type === "error-text") {
    return {
      ...output,
      value: truncatePromptContent(output.value, STALE_STRING_CHAR_LIMIT),
    };
  }

  if (output.type !== "json" || !isJsonObject(output.value)) return output;

  const project = STALE_RESULT_PROJECTIONS[toolName];
  const projected = project?.(output.value) ?? truncateStrings(output.value);

  return {
    ...output,
    value: { ...projected, trimmedForContext: TRIMMED_NOTE },
  };
}

const STALE_RESULT_PROJECTIONS: Record<
  string,
  (value: Record<string, JSONValue>) => Record<string, JSONValue> | null
> = {
  searchInbox: (value) => {
    if (!Array.isArray(value.messages)) return null;

    return {
      ...pick(value, [
        "queryUsed",
        "totalReturned",
        "exactCount",
        "countError",
        "nextPageToken",
        "hasMore",
      ]),
      messages: value.messages.map((message) =>
        isJsonObject(message)
          ? pick(message, [
              "messageId",
              "threadId",
              "cardRef",
              "subject",
              "from",
              "date",
              "isUnread",
              "category",
            ])
          : message,
      ),
    };
  },
  readEmail: (value) => ({
    ...(isJsonObject(value.thread) && Array.isArray(value.thread.messages)
      ? {
          thread: {
            omittedEarlierMessages: value.thread.omittedEarlierMessages,
            messages: value.thread.messages.map((message) =>
              isJsonObject(message)
                ? pick(message, ["messageId", "sent", "date"])
                : message,
            ),
          },
        }
      : pick(value, ["thread"])),
    ...pick(value, [
      "messageId",
      "threadId",
      "from",
      "to",
      "cc",
      "subject",
      "date",
      "attachments",
      "error",
    ]),
    ...(typeof value.content === "string"
      ? {
          content: truncatePromptContent(
            value.content,
            STALE_STRING_CHAR_LIMIT,
          ),
        }
      : {}),
  }),
};

function truncateStrings(value: Record<string, JSONValue>) {
  return truncateJsonStrings(value) as Record<string, JSONValue>;
}

function truncateJsonStrings(value: JSONValue): JSONValue {
  if (typeof value === "string") {
    return truncatePromptContent(value, STALE_STRING_CHAR_LIMIT);
  }
  if (Array.isArray(value)) return value.map(truncateJsonStrings);
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        truncateJsonStrings(entry),
      ]),
    );
  }

  return value;
}

function pick(value: Record<string, JSONValue>, keys: string[]) {
  return Object.fromEntries(
    keys.flatMap((key) => (key in value ? [[key, value[key]]] : [])),
  );
}

function isJsonObject(
  value: JSONValue | undefined,
): value is Record<string, JSONValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
