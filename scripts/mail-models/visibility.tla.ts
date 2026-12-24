import { invalidateDiscardedSlot } from "../../apps/web/utils/mail-engine/compose-policy.ts";

// The engine kept a competing reply. The local clear may have been superseded.
let slot = "empty";
let finished = false;
let invalidated = false;
export function localEdit() {
  if (!finished) slot = "edited";
}
export function anotherDiscard() {
  if (!finished) slot = "replaced";
}
export function refusedClear() {
  if (finished) return;
  invalidated = invalidateDiscardedSlot(slot === "empty", slot !== "edited");
  finished = true;
}
export function onlyReleaseOriginalSlot() {
  return !finished || invalidated === (slot === "empty");
}
