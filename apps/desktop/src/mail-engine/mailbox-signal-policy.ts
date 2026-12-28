// A silence timeout cancels one read. Closing the account stops the follower,
// even when the read rejects after both signals have fired.
export function mailboxSignalRetry(input: {
  stopped: boolean;
  timedOut: boolean;
  outcome: "closed" | "failed" | "aborted";
}) {
  if (input.stopped) return "stop";
  if (input.timedOut) return "backoff";
  if (input.outcome === "aborted") return "stop";
  return input.outcome === "closed" ? "reconnect" : "backoff";
}
