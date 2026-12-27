import { scheduledCompletion } from "../../apps/web/utils/scheduled-actions/completion.ts";

let status = "APPLYING";
let failed = false;
let finished = false;

export function immediateFailure() {
  failed = true;
  status = "ERROR";
}
export function delayedSuccess() {
  if (finished) return;
  finished = true;
  if (status === scheduledCompletion.where.status) status = scheduledCompletion.data.status;
}
export function preserveFailure() {
  return !failed || status === "ERROR";
}
