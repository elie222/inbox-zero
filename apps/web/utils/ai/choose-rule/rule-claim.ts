export const unfinishedImmediateActionFilter = {
  scheduledAction: null,
  OR: [{ executionStatus: "FAILED" as const }, { executionStatus: null }],
};

// Allow more than twice the longest hosted request (800 seconds).
export function ruleClaimCutoff(now: number) {
  return now - 30 * 60 * 1000;
}
