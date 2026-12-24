import { canResumeReplyWriter, ownsClearedReply } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let source = "waiting";
let resumed = false;
let checked = false;

export function originalRow() {
  if (source === "waiting") source = "original";
}
export function ownReplay() {
  if (source === "waiting") source = "replayed";
}
export function anotherTab() {
  if (source === "waiting") source = "foreign";
}
export function sameTextLater() {
  if (source === "waiting") source = "later";
}
export function changedText() {
  if (source === "waiting") source = "changed";
}
export function ownClear() {
  if (source === "waiting") source = "ownClear";
}
export function competingClear() {
  if (source === "waiting") source = "competingClear";
}
export function retry() {
  if (source === "waiting" || checked) return;
  if (source === "ownClear" || source === "competingClear") {
    resumed = ownsClearedReply(true, source === "ownClear");
    checked = true;
    return;
  }
  const owner = source === "foreign" ? "other" : source === "replayed" ? "self" : undefined;
  resumed = canResumeReplyWriter(
    source !== "changed",
    source !== "later" && source !== "replayed",
    owner,
    "self",
  );
  checked = true;
}
export function resumeOnlyOwnReply() {
  return !checked || resumed === (source === "original" || source === "replayed" || source === "ownClear");
}
