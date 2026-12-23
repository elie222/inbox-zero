import { draftDownloadReplaced } from "../../apps/web/utils/mail-engine/preview-policy.ts";

let replaced = false;
let completed = false;
let visible = true;
let incorrectSave = false;

export function replaceDraft() {
  replaced = true;
}
export function pageAway() {
  visible = false;
}
export function complete() {
  if (completed) return;
  completed = true;
  const copies = replaced ? ["original", "replacement"] : ["original"];
  const save = !draftDownloadReplaced("original", copies);
  incorrectSave = (replaced && save) || (!visible && !replaced && !save);
}
export function noSupersededSave() {
  return !incorrectSave;
}
