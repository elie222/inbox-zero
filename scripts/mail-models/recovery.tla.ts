import {
  afterUndoSave,
  reconcileUndoSave,
} from "../../apps/web/utils/mail-engine/compose-policy.ts";

// Start after the cleared revision is reserved and recovery starts its write.
let phase = "saving";
let claimed = false;
let signedOut = false;
let switched = false;
let conflict = false;
let committed = false;
let published = false;
let acknowledged = false;

export function editOrDiscard() {
  if (phase === "saving" && !signedOut) claimed = true;
}
export function signOut() {
  if (phase === "saving") signedOut = true;
}
export function changeClient() {
  if (phase === "saving") switched = true;
}
export function otherTabWins() {
  if (phase === "saving") conflict = true;
}
export function complete() {
  if (phase === "saving") finish(conflict ? "conflict" : "saved");
}
export function loseAcknowledgement() {
  if (phase !== "saving" || switched || signedOut) return;
  finish(reconcileUndoSave(!conflict, !conflict, 1, 2));
  committed = !conflict;
}
export function offline() {
  if (phase === "saving" && !conflict) finish(undefined);
}
export function preserveOwnership() {
  if (phase === "saving") return true;
  if (signedOut || conflict) return !published && !acknowledged;
  if (committed && !acknowledged) return false;
  if (claimed) return !published;
  return published === (committed || !switched);
}
function finish(result: "saved" | "matching" | "conflict" | undefined) {
  const decision = afterUndoSave(result, !signedOut, !switched, claimed);
  phase = "finished";
  committed = result === "saved";
  published = decision === "restore";
  acknowledged = committed && decision !== "ignore";
}
