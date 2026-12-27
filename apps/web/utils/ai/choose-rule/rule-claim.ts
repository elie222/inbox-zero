export const activeScheduledStatuses = ["PENDING", "EXECUTING"] as const;

// Allow more than twice the longest hosted request (800 seconds).
export function ruleClaimCutoff(now: number) {
  return now - 30 * 60 * 1000;
}
