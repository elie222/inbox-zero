import { shouldRestorePreview } from "../../apps/web/utils/mail-engine/preview-policy.ts";

// One settled handoff. Another preview can open and close between syncs.
let displaced = false;
let otherOpen = false;
let restorations = 0;
let interrupted = false;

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
function reconcile() {
  if (
    shouldRestorePreview({
      restored: restorations > 0,
      previewOpen: otherOpen,
      displaced,
    })
  ) {
    restorations += 1;
    if (otherOpen) interrupted = true;
  }
}
export function restoreOnceWhenFree() {
  return (
    !interrupted &&
    restorations <= 1 &&
    (!displaced || otherOpen || restorations === 1)
  );
}
