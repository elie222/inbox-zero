/**
 * A reply or forward asked for before the conversation's messages loaded,
 * for example R or A pressed on a row of the closed list.
 */
export type PendingComposeRequest = {
  mode: "reply" | "forward";
  threadKey: string;
  /** A reply to everyone (A, Enter) rather than to the sender (R). */
  replyAll?: boolean;
};

export type PendingComposeOutcome =
  | { kind: "wait" }
  | { kind: "drop" }
  | { kind: "reply"; messageId: string; replyAll: boolean }
  | { kind: "forward"; messageId: string };

export function resolvePendingComposeRequest(
  request: PendingComposeRequest,
  reader: {
    openThreadKey: string | null | undefined;
    settled: boolean;
    messageId: string | undefined;
  },
): PendingComposeOutcome {
  // The user moved to another conversation before this one loaded.
  if (request.threadKey !== reader.openThreadKey) return { kind: "drop" };
  if (!reader.settled || !reader.messageId) return { kind: "wait" };
  if (request.mode === "forward")
    return { kind: "forward", messageId: reader.messageId };
  return {
    kind: "reply",
    messageId: reader.messageId,
    replyAll: request.replyAll ?? false,
  };
}
