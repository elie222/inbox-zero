import { ruleClaimCutoff } from "../../apps/web/utils/ai/choose-rule/rule-claim.ts";

let state = "error";
let active = false;
let duplicate = false;
let now = 1;
let claimedAt = 0;

export function retry() {
  if (state === "error") {
    if (active) duplicate = true;
    active = true;
    claimedAt = now - 1;
    state = "applying";
  }
}
export function delayedCompletion() {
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
