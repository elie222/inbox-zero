import { project } from "./projection.ts";
let inbox = true;
let archived = false;
let restored = false;
let foreign = false;
export function sync() {
  inbox = !inbox;
}
export function queueArchive() {
  if (!restored) archived = true;
}
export function queueRestore() {
  restored = true;
}
export function retireArchive() {
  archived = false;
}
export function retireRestore() {
  restored = false;
}
export function otherAccount() {
  foreign = !foreign;
}
export function pendingOverlaysSurviveSync() {
  const result = project(inbox, archived, restored, foreign);
  return (
    result.visible === (restored || (inbox && !archived)) &&
    result.pending === (archived ? 1 : 0) + (restored ? 1 : 0)
  );
}
