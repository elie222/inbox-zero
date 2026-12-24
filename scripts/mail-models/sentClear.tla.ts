import { shouldClearAfterDelivery, afterSentClearRetry, retrySentClear } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let outcome: "held" | "failed" | "cancelled" | "sent" = "held";
let pending = false;
let revision = 1;
let same = true;
let selected = false;
let checked = false;
let hidden = false;

export function failSend() {
  if (outcome === "held") outcome = "failed";
}
export function cancelSend() {
  if (outcome === "held") outcome = "cancelled";
}
export function sent() {
  if (outcome === "held") outcome = "sent";
}
export function cleanupFailed() {
  if (outcome !== "held") pending = shouldClearAfterDelivery(outcome);
}
export function editInAnotherTab() {
  if (!checked) revision = 2;
}
export function recreate() {
  if (!checked) same = false;
}
export function reload() {
  if (!pending || checked) return;
  if (selected) return;
  selected = retrySentClear(same, 1, revision);
  if (!selected) checked = true;
}
export function complete() {
  if (!selected || checked) return;
  hidden = afterSentClearRetry(same && revision === 1 ? "saved" : "conflict") !== "reload";
  checked = true;
}
export function hideOnlySentRevision() {
  if (pending && outcome !== "sent") return false;
  return !checked || hidden === (same && revision === 1);
}
