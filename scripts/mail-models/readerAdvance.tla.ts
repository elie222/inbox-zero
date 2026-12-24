import { shouldRollbackReaderAfterFailedRemoval } from "../../apps/web/utils/mail-engine/mail-ui-policy.ts";

// Archiving open thread A advances to B while admission is in flight.
// A late failure must never hijack the reader once the user moved or B settled.
let openThread: "A" | "B" | "C" = "A";
let archivingA = false;
let advancedSettled = false;
let slow = false;
let hijacked = false;

export function archiveA() {
  if (openThread !== "A" || archivingA) return;
  archivingA = true;
  openThread = "B";
  advancedSettled = false;
  slow = false;
}

export function settleB() {
  if (!archivingA || openThread !== "B" || advancedSettled) return;
  advancedSettled = true;
}

export function delayElapses() {
  if (!archivingA || slow) return;
  slow = true;
}

export function navigateToC() {
  if (openThread !== "B") return;
  openThread = "C";
}

export function archiveAFails() {
  if (!archivingA) return;
  const shouldRollback = shouldRollbackReaderAfterFailedRemoval({
    removedOpenKey: "A",
    queuedOpenThread: false,
    stayedWhereAdvanced: openThread === "B",
    advancedThreadSettled: advancedSettled,
    elapsedMs: slow ? 500 : 100,
  });
  archivingA = false;
  if (shouldRollback) {
    if (openThread !== "B" || advancedSettled || slow) hijacked = true;
    openThread = "A";
  }
}

export function archiveASucceeds() {
  if (!archivingA) return;
  archivingA = false;
}

export function neverHijackSettledReader() {
  return !hijacked;
}
