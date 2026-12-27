import { unfinishedImmediateActionFilter, ruleClaimCutoff } from "../../apps/web/utils/ai/choose-rule/rule-claim.ts";

let state = "error";
let active = false;
let duplicate = false;
let now = 1;
let claimedAt = 0;
let scheduled = "none";
let replayedScheduled = false;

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
  return !replayedScheduled;
}

export function retry() {
  if (state === "error") {
    if (active) duplicate = true;
    if (scheduled === "EXECUTING" && unfinishedImmediateActionFilter.scheduledAction === undefined) {
      replayedScheduled = true;
    }
    active = true;
    claimedAt = now - 1;
    state = "applying";
  }
}
export function recover() {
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
