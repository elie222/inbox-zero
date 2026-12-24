import { afterSentClearRetry, retrySentClear } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let pending = false;
let revision = 1;
let same = true;
let selected = false;
let checked = false;
let hidden = false;

export function cleanupFailed() {
  pending = true;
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
  return !checked || hidden === (same && revision === 1);
}
