// A silence timeout cancels one read. Closing the account stops the follower,
// even when the read rejects after both signals have fired.
export function shouldRetryMailboxSignal(input: {
  stopped: boolean;
  timedOut: boolean;
  abortError: boolean;
}) {
  return !input.stopped && (input.timedOut || !input.abortError);
}
