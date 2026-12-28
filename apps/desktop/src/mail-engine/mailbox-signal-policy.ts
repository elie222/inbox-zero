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

// The server sends ready immediately and normally rotates at 270s. A minute
// after the first event allows two heartbeats before we reset the backoff.
export function mailboxSignalClose(activeMs: number) {
  return activeMs >= 60_000 ? "closed" : "failed";
}
