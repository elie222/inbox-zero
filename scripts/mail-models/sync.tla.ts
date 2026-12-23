// A queued send hides its known copies. A late save must respect undo.
let queued = false;
let restored = false;
let synced = false;
let hidden = false;
export function queue() {
  if (!queued) {
    queued = true;
    hidden = true;
  }
}
export function undoOrFail() {
  if (queued) {
    restored = true;
    hidden = false;
  }
}
export function lateSave() {
  if (queued && !synced) {
    synced = true;
    if (!restored) hidden = true;
  }
}
export function restoredStaysVisible() {
  return !restored || !hidden;
}
