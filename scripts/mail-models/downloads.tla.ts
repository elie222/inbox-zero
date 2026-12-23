import { downloadOwner } from "../../apps/web/utils/mail-engine/preview-policy.ts";

let replaced = false;
let completed = false;
let savedAfterReplacement = false;

export function replaceDraft() {
  replaced = true;
}
export function complete() {
  if (completed) return;
  completed = true;
  savedAfterReplacement = replaced && downloadOwner(true, true) === "conversation";
}
export function noSupersededSave() {
  return !savedAfterReplacement;
}
