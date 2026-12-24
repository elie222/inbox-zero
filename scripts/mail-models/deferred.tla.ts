import { deferredCleanupAction } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let status = "verifying";
let action = "none";
let restarted = false;

export function reload() {
  restarted = true;
}
export function cancel() {
  if (status === "verifying") status = "cancelled";
}
export function deliver() {
  if (status === "verifying") status = "succeeded";
}
export function check() {
  if (restarted && (action === "none" || action === "wait")) action = deferredCleanupAction(status);
}
export function clearOnlyDelivered() {
  return (action !== "clear" || status === "succeeded") && (action !== "restore" || status === "cancelled");
}
