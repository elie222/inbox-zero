import { deferredCleanupAction } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let status = "verifying";
let action = "none";
let restarted = false;
let watching = false;
let notified = false;
let observedSettled = false;

export function reload() {
  if (!restarted) {
    restarted = true;
    const next = deferredCleanupAction(status);
    action = next;
    if (next === "wait") watching = true;
    if (status !== "verifying") observedSettled = true;
  }
}

export function cancel() {
  if (status === "verifying") {
    status = "cancelled";
    if (watching) notified = true;
  }
}

export function deliver() {
  if (status === "verifying") {
    status = "succeeded";
    if (watching) notified = true;
  }
}

export function onOperationUpdate() {
  if (watching && notified) {
    notified = false;
    const next = deferredCleanupAction(status);
    action = next;
    if (next !== "wait") watching = false;
    if (status !== "verifying") observedSettled = true;
  }
}

export function clearOnlyDelivered() {
  if (action === "clear" && status !== "succeeded") return false;
  if (action === "restore" && status !== "cancelled") return false;
  if (observedSettled) {
    if (status === "succeeded" && action !== "clear") return false;
    if (status === "cancelled" && action !== "restore") return false;
  }
  return true;
}
