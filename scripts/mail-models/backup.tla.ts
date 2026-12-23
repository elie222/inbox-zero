import { keepDraftBackup } from "../../apps/web/utils/mail-engine/compose-policy.ts";

// The original reply was edited at time 2. Undo must keep that timestamp.
let backup = "none";
let editTime = 0;
let recovered = false;
export function olderEdit() {
  edit(1);
}
export function simultaneousEdit() {
  edit(2);
}
export function newerEdit() {
  edit(3);
}
export function undo() {
  if (recovered) return;
  recovered = true;
  if (backup === "none" || keepDraftBackup(editTime, 2, true, false))
    backup = "undo";
}
export function preserveNewest() {
  if (editTime >= 2) return backup === "edit";
  if (recovered) return backup === "undo";
  return editTime === 0 || backup === "edit";
}
function edit(time: number) {
  if (time <= editTime) return;
  const previous = backup === "undo" ? 2 : editTime;
  editTime = time;
  if (keepDraftBackup(previous, time, false, false)) backup = "edit";
}
