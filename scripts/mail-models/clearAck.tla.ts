import { confirmedClear } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let row = "unknown";
let read = false;
let accepted = false;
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
  accepted = confirmedClear(row !== "edited", 1, row === "later" ? 3 : 2);
}
export function onlyConfirmNextClear() {
  return !read || accepted === (row === "cleared");
}
