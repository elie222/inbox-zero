import { reconcileUndoSave } from "../../apps/web/utils/mail-engine/compose-policy.ts";

// The recovery response and its first read were both lost. The next clear
// encounters a conflict. Its retry still uses the revision it read.
let owner = "undo";
let checked = false;
let removed = false;

export function otherTabEdits() {
  if (!checked && owner === "undo") owner = "edited";
}
export function otherTabResaves() {
  if (!checked && owner === "undo") owner = "identical";
}
export function discard() {
  if (checked) return;
  checked = true;
  const revision = owner === "undo" ? 2 : 3;
  removed = reconcileUndoSave(owner !== "edited", 1, revision) === "saved";
}
export function onlyDiscardOwnWrite() {
  return !checked || removed === (owner === "undo");
}
