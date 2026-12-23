import { shouldRestorePreview } from "../../apps/web/utils/mail-engine/preview-policy.ts";

// One settled handoff. Another preview can open and close between syncs.
let displaced = false;
let otherOpen = false;
let restorations = 0;
let interrupted = false;
let cancelled = false;

export function sync() {
  displaced = true;
  reconcile();
}
export function openOther() {
  otherOpen = true;
  reconcile();
}
export function closeOther() {
  otherOpen = false;
  reconcile();
}
export function revealList() {
  cancelled = true;
  otherOpen = false;
  reconcile();
}
function reconcile() {
  let restoration: "pending" | "restored" | "cancelled" = "pending";
  if (restorations > 0) restoration = "restored";
  if (cancelled) restoration = "cancelled";
  if (
    shouldRestorePreview({
      restoration,
      previewOpen: otherOpen,
      displaced,
    })
  ) {
    restorations += 1;
    if (otherOpen || cancelled) interrupted = true;
  }
}
export function restoreOnceWhenFree() {
  return (
    !interrupted &&
    restorations <= 1 &&
    (cancelled || !displaced || otherOpen || restorations === 1)
  );
}
