import { canAutoReadPreview } from "../../apps/web/utils/mail-engine/preview-policy.ts";

let displaced = false;
let restored = false;
let invalidRead = false;

export function sync() {
  displaced = true;
}
export function restore() {
  if (displaced) restored = true;
}
export function recover() {
  if (restored) displaced = false;
}
export function read() {
  if (canAutoReadPreview(restored ? "restored" : "pending", displaced)) {
    invalidRead = displaced || restored;
  }
}
export function refusedStaysUnread() {
  return !invalidRead;
}
