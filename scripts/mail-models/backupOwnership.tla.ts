import {
  selectBackupToPersist,
  shouldForgetKeptBackup,
} from "../../apps/web/utils/mail-engine/compose-policy.ts";

// Writer B holds an accepted offline edit at time 1.
// Stale writer A attempts to save at time 2.
let hasB = true;
let hasA = false;
let accepted: string | null = "B";
let kept = "none";
let keptTime = 0;
let pageHidden = false;
let ownerCommitted = false;

export function staleSave() {
  if (!hasA) hasA = true;
}

export function pagehide() {
  pageHidden = true;
  const edits: Array<{ writerId: string; editId: string; updatedAt: number }> =
    [];
  if (hasB) edits.push({ writerId: "B", editId: "B", updatedAt: 1 });
  if (hasA) edits.push({ writerId: "A", editId: "A", updatedAt: 2 });
  const chosen = selectBackupToPersist(edits, accepted);
  if (chosen) {
    kept = chosen.editId;
    keptTime = chosen.updatedAt;
  }
}

export function staleReject() {
  if (!hasA) return;
  hasA = false;
  if (
    kept !== "none" &&
    shouldForgetKeptBackup(kept, keptTime, "A", 2, "rejected")
  ) {
    kept = "none";
    keptTime = 0;
  }
}

export function ownerCommit() {
  if (!hasB) return;
  hasB = false;
  accepted = null;
  ownerCommitted = true;
  if (
    kept !== "none" &&
    shouldForgetKeptBackup(kept, keptTime, "B", 1, "saved")
  ) {
    kept = "none";
    keptTime = 0;
  }
}

export function preserveOwnerBackup() {
  if (ownerCommitted) return kept !== "B";
  if (!hasB) return false;
  if (pageHidden) return kept === "B";
  return true;
}
