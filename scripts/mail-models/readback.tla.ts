import {
  afterUndoSave,
  reconcileUndoSave,
} from "../../apps/web/utils/mail-engine/compose-policy.ts";

// The recovery response and its first read were both lost. The next clear
// encounters a conflict. Its retry still uses the revision it read.
let owner = "undo";
let checked = false;
let removed = false;
let visibleWithoutDiscard = false;

export function otherTabWinsFirst() {
  if (!checked && owner === "undo") owner = "first";
}
export function otherTabEdits() {
  if (!checked && owner === "undo") owner = "edited";
}
export function otherTabResaves() {
  if (!checked && owner === "undo") owner = "identical";
}
export function discard() {
  if (checked) return;
  checked = true;
  const revision = owner === "undo" || owner === "first" ? 2 : 3;
  const result = reconcileUndoSave(
    owner !== "edited",
    owner === "undo" || owner === "identical",
    1,
    revision,
  );
  removed =
    result === "saved" || afterUndoSave(result, true, true, true) === "restore";
  visibleWithoutDiscard =
    afterUndoSave(result, true, true, false) === "restore";
}
export function onlyDiscardOwnWrite() {
  if (!checked) return true;
  return (
    removed === (owner === "undo") &&
    visibleWithoutDiscard === (owner !== "edited")
  );
}
