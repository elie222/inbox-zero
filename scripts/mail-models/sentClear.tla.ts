import { retrySentClear } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let pending = false;
let revision = 1;
let same = true;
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
  hidden = retrySentClear(same, 1, revision);
  checked = true;
}
export function hideOnlySentRevision() {
  return !checked || hidden === (same && revision === 1);
}
