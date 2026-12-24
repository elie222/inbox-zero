import {
  confirmedClear,
  afterClearFailure,
} from "../../apps/web/utils/mail-engine/compose-policy.ts";

let row = "unknown";
let read = false;
let accepted = false;
let active = true;
let sent = false;
export function acceptedSend() {
  if (!read) sent = true;
}
export function competingClear() {
  if (row === "unknown") row = "other";
}
let original = true;
let decision = "ignore";
export function signOut() {
  if (!read) active = false;
}
export function replace() {
  if (!read) original = false;
}
export function unavailable() {
  if (row === "unknown") row = "offline";
}
export function failed() {
  if (row === "unknown") row = "failed";
}
export function cleared() {
  if (row === "unknown") row = "cleared";
}
export function edited() {
  if (row === "unknown") row = "edited";
}
export function laterDiscard() {
  if (row === "unknown") row = "later";
}
export function readBack() {
  if (row === "unknown" || read) return;
  read = true;
  accepted = confirmedClear(
    row === "cleared" || row === "later",
    1,
    row === "later" ? 3 : 2,
  );
  if (!accepted)
    decision = afterClearFailure(original, active, row !== "failed", sent);
}
export function onlyConfirmNextClear() {
  if (!read) return true;
  if (accepted !== (row === "cleared")) return false;
  if (sent || accepted || !active || !original) return decision === "ignore";
  if (row === "failed") return decision === "restore";
  return decision === "reload";
}
