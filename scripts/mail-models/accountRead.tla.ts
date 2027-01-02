import { isCurrentAccountRead } from "../../apps/web/utils/account-read-policy.ts";

type Phase = "pending" | "resolved" | "rejected" | "done";

let inflight: string | null = "before";
let before: Phase = "pending";
let after: Phase | "idle" = "idle";
let reset = false;
let wrongNotification = false;

export function resetOnSave() {
  if (reset) return;
  reset = true;
  inflight = null;
}

export function refreshAfterSave() {
  if (!reset || after !== "idle") return;
  after = "pending";
  inflight = "after";
}

export function resolveBefore() {
  if (before !== "pending") return;
  before = "resolved";
  const notify = isCurrentAccountRead(inflight, "before");
  if (notify !== !reset) wrongNotification = true;
}

export function rejectBefore() {
  if (before === "pending") before = "rejected";
}

// The save can reset the slot between the success handler and finally.
export function cleanupBefore() {
  if (before !== "resolved" && before !== "rejected") return;
  before = "done";
  if (isCurrentAccountRead(inflight, "before")) inflight = null;
}

export function resolveAfter() {
  if (after !== "pending") return;
  after = "resolved";
  if (!isCurrentAccountRead(inflight, "after")) wrongNotification = true;
}

export function rejectAfter() {
  if (after === "pending") after = "rejected";
}

export function cleanupAfter() {
  if (after !== "resolved" && after !== "rejected") return;
  after = "done";
  if (isCurrentAccountRead(inflight, "after")) inflight = null;
}

export function preserveCurrentRead() {
  if (wrongNotification) return false;
  if (!reset) return inflight === (before === "done" ? null : "before");
  if (after === "idle" || after === "done") return inflight === null;
  return inflight === "after";
}
