import { draftDownloadInvalidated } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let recorded = false;
let synced = false;
let completed = false;
let suppressed = false;
let visible = true;
let incorrectSave = false;

export function replaceDraft() {
  recorded = true;
}
export function sync() {
  synced = true;
}
export function sendOrEditLocally() {
  suppressed = true;
}
export function pageAway() {
  visible = false;
}
export function complete() {
  if (completed) return;
  completed = true;
  const copies = recorded ? ["original", "replacement"] : ["original"];
  const available = new Set<string>();
  if (visible) available.add("original");
  if (synced) available.add("replacement");
  const save = !draftDownloadInvalidated("original", copies, available, suppressed);
  const replaced = suppressed || (recorded && synced);
  incorrectSave = replaced === save;
}
export function noSupersededSave() {
  return !incorrectSave;
}
