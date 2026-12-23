import { lateDraftCopiesToHide } from "../../apps/web/utils/mail-engine/compose-policy.ts";

// The first copy is already hidden. The same slot can acquire another reply
// before the original save callback reads it.
let restored = false;
let slot = "first";
let observed = "waiting";
let hidden = "";

export function undoOrFail() {
  restored = true;
  hidden = "";
}
export function clear() {
  if (slot === "first") slot = "empty";
}
export function newReply() {
  if (slot === "empty") slot = "second";
}
export function lateSave() {
  if (observed !== "waiting") return;
  observed = slot;
  const saved =
    slot === "empty"
      ? null
      : { requestId: slot, providerDraftMessageIds: ["original", slot] };
  hidden = lateDraftCopiesToHide("first", saved, restored, ["original"]).join(
    ",",
  );
}
export function hideOnlySendingCopies() {
  if (restored || observed !== "first") return hidden === "";
  return hidden === "first";
}
