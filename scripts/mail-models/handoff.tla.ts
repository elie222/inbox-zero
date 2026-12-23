import { closeDraftSession } from "../../apps/web/utils/mail-engine/compose-policy.ts";
// Start with A saved. An edit toggles between A and B.
let edited = false;
let saved = false;
let writing = false;
let snapshot = false;
let closed = false;
let registered = true;
let sending = false;

export function edit() {
  if (!closed) edited = !edited;
}
export function flush() {
  if (!closed && !writing && edited !== saved) {
    snapshot = edited;
    writing = true;
  }
}
export function complete() {
  if (writing) {
    saved = snapshot;
    writing = false;
  }
}
export function close() {
  if (!closed) {
    closed = true;
    if (closeDraftSession(true, writing, edited === saved) === "release")
      registered = false;
  }
}
export function reopenAndCloseWithoutEditing() {
  if (closed && !writing) registered = false;
}
export function reopenAndSend() {
  if (closed && !(registered && writing)) sending = true;
}
export function noSaveDuringSend() {
  return !(sending && writing);
}
