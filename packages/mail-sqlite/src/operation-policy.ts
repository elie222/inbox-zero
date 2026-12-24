// The attempt ID can outlive the claim during backoff or receipt polling.
export function canSettleAttempt(status: unknown, claimedBy: unknown) {
  return (
    claimedBy != null &&
    status !== "succeeded" &&
    status !== "failed" &&
    status !== "cancelled" &&
    status !== "superseded"
  );
}
