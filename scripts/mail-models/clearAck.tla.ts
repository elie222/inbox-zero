import {
  confirmedClear,
  rollbackFailedClear,
} from "../../apps/web/utils/mail-engine/compose-policy.ts";

let row = "unknown";
let read = false;
let accepted = false;
let active = true;
let original = true;
let rolledBack = false;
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
  rolledBack =
    !accepted && rollbackFailedClear(original, active, row !== "failed");
}
export function onlyConfirmNextClear() {
  return (
    !read ||
    (accepted === (row === "cleared") &&
      rolledBack === (row === "failed" && active && original))
  );
}
