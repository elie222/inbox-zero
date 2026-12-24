import { canSettleAttempt } from "../../packages/mail-sqlite/src/operation-policy.ts";

// The SQL lookup already matched the attempt ID. A new claim replaces it.
let status = "executing";
let claimed = true;
let settled = false;
let duplicate = false;

export function accept() {
  settle("verifying");
}
export function loseResponse() {
  settle("uncertain");
}
export function backoff() {
  settle("retry_wait");
}
export function confirm() {
  settle("succeeded");
}
export function cancel() {
  if (status === "verifying") {
    status = "cancelled";
    claimed = false;
  }
}
export function settleOnce() {
  return !duplicate;
}
function settle(next: string) {
  if (!canSettleAttempt(status, claimed ? "worker" : null)) return;
  if (settled) duplicate = true;
  settled = true;
  status = next;
  claimed = false;
}
