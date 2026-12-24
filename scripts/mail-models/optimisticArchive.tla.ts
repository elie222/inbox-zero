import {
  nextOptimisticArchivePhase,
  type OptimisticArchivePhase,
} from "../../apps/web/utils/mail-engine/mail-ui-policy.ts";

// One archived thread across IPC admission, pushed mailbox snapshots, new mail
// returning the thread before admission settles, rejection, and undo.
let phase: OptimisticArchivePhase = "visible";
let inSource = true;
let droppedOnce = false;
let admitted = false;
let newMailArrived = false;
let undone = false;
let flashedBack = false;

export function submitArchive() {
  if (phase !== "visible" || !inSource || admitted || newMailArrived) return;
  phase = nextOptimisticArchivePhase(phase, { type: "submit" });
}

export function ipcAdmitted() {
  if (phase !== "hiding" && phase !== "hiding_dropped") return;
  admitted = true;
  phase = nextOptimisticArchivePhase(phase, {
    type: "admitted",
    stillInSource: inSource,
  });
  if (!newMailArrived && phase === "visible" && inSource) flashedBack = true;
}

export function ipcRejected() {
  if (phase !== "hiding" && phase !== "hiding_dropped") return;
  phase = nextOptimisticArchivePhase(phase, { type: "rejected" });
}

export function snapshotDrops() {
  if (!inSource || phase === "visible") return;
  inSource = false;
  droppedOnce = true;
  phase = nextOptimisticArchivePhase(phase, {
    type: "source_updated",
    inSource: false,
  });
}

export function newMailReturns() {
  if (inSource || !droppedOnce || newMailArrived || undone) return;
  inSource = true;
  newMailArrived = true;
  phase = nextOptimisticArchivePhase(phase, {
    type: "source_updated",
    inSource: true,
  });
}

export function undoRestore() {
  if (!admitted || undone) return;
  undone = true;
  inSource = true;
  phase = nextOptimisticArchivePhase(phase, { type: "restored" });
}

export function noFlashBackAndUndoVisible() {
  return (
    !flashedBack &&
    (!undone || phase === "visible") &&
    (!(admitted && newMailArrived) || phase === "visible")
  );
}
