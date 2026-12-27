import { activeScheduledStatuses, ruleClaimCutoff } from "../../apps/web/utils/ai/choose-rule/rule-claim.ts";

let state = "error";
let active = false;
let duplicate = false;
let now = 1;
let claimedAt = 0;
let scheduled = "none";

export function schedule() {
  if (state === "applying" && scheduled === "none") scheduled = "PENDING";
}
export function startDelayed() {
  if (scheduled === "PENDING") scheduled = "EXECUTING";
}
export function finishDelayed() {
  if (scheduled === "EXECUTING") scheduled = "done";
}
export function workerKeepsRule() {
  return state !== "error" || (scheduled !== "PENDING" && scheduled !== "EXECUTING");
}

export function retry() {
  if (state === "error") {
    if (active) duplicate = true;
    active = true;
    claimedAt = now - 1;
    state = "applying";
  }
}
export function recover() {
  if (activeScheduledStatuses.some(status => status === scheduled)) return;
  if (state === "applying" && claimedAt < ruleClaimCutoff(now)) state = "error";
}
export function abandon() {
  if (active && now === 1) {
    active = false;
    now = 1_800_001;
  }
}
export function exclusiveRetry() {
  return !duplicate;
}
