import {
  nextOptimisticArchivePhase,
  type OptimisticArchivePhase,
} from "../../apps/web/utils/mail-engine/mail-ui-policy.ts";

// One archived thread across IPC admission, pushed mailbox snapshots, and undo.
let phase: OptimisticArchivePhase = "visible";
let inSource = true;
let admitted = false;
let undone = false;
let flashedBack = false;

export function submitArchive() {
  if (phase !== "visible" || !inSource || admitted) return;
  phase = nextOptimisticArchivePhase(phase, { type: "submit" });
}

export function ipcAdmitted() {
  if (phase !== "hiding") return;
  admitted = true;
  phase = nextOptimisticArchivePhase(phase, {
    type: "admitted",
    stillInSource: inSource,
  });
  if (phase === "visible" && inSource) flashedBack = true;
}

export function ipcRejected() {
  if (phase !== "hiding") return;
  phase = nextOptimisticArchivePhase(phase, { type: "rejected" });
}

export function snapshotDrops() {
  if (!inSource || phase === "visible") return;
  inSource = false;
  phase = nextOptimisticArchivePhase(phase, {
    type: "source_updated",
    inSource: false,
  });
}

export function undoRestore() {
  if (!admitted || undone) return;
  undone = true;
  inSource = true;
  phase = nextOptimisticArchivePhase(phase, { type: "restored" });
}

export function noFlashBackAndUndoVisible() {
  return !flashedBack && (!undone || phase === "visible");
}
