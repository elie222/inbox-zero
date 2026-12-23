"use client";

import { createContext, useContext } from "react";

export type EmailMeta = {
  messageId: string;
  from: string;
  subject: string;
  snippet: string;
  date: string;
  isUnread: boolean;
  externalUrl?: string;
};

export type EmailLookup = Map<string, EmailMeta>;

const EmailLookupContext = createContext<EmailLookup>(new Map());

export const EmailLookupProvider = EmailLookupContext.Provider;

export function useEmailLookup() {
  return useContext(EmailLookupContext);
}

// Resolve both saved thread IDs and short card references to provider IDs.
// Outside a chat there is no tool history to validate against.
const KnownThreadIdsContext = createContext<Map<string, string> | null>(null);

export const KnownThreadIdsProvider = KnownThreadIdsContext.Provider;

export function useKnownThreadIds() {
  return useContext(KnownThreadIdsContext);
}

export function collectToolThreadIds(
  messages: Array<{ parts?: Array<{ type: string }> }>,
) {
  const threadIds = new Map<string, string>();
  const ambiguous = new Set<string>();
  function register(key: string, threadId: string) {
    if (ambiguous.has(key)) return;
    if (threadIds.has(key) && threadIds.get(key) !== threadId) {
      threadIds.delete(key);
      ambiguous.add(key);
      return;
    }
    threadIds.set(key, threadId);
  }
  const collect = (value: unknown, fromSearch: boolean) => {
    if (Array.isArray(value)) {
      for (const entry of value) collect(entry, fromSearch);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    for (const [key, entry] of Object.entries(value)) {
      if (key === "threadId" && typeof entry === "string") {
        register(entry, entry);
        if (
          fromSearch &&
          "cardRef" in value &&
          typeof value.cardRef === "string"
        ) {
          register(value.cardRef, entry);
        }
      } else if (key === "threadIds" && Array.isArray(entry)) {
        for (const id of entry) if (typeof id === "string") register(id, id);
      } else {
        collect(entry, fromSearch);
      }
    }
  };

  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (!part.type.startsWith("tool-") || !isSuccessfulOutput(part)) continue;
      collect(part.output, part.type === "tool-searchInbox");
    }
  }
  return threadIds;
}

function isSuccessfulOutput(
  part: object,
): part is { state: "output-available"; output: unknown } {
  if (!("state" in part) || part.state !== "output-available") return false;
  const output = "output" in part ? part.output : undefined;
  return !(typeof output === "object" && output !== null && "error" in output);
}
