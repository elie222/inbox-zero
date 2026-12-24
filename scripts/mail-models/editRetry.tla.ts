import { canRetryReplyEdit } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let storedTime = 0;
let sameWriter = false;
let retried = false;
let wrote = false;

export function olderEdit() {
  if (storedTime === 0) storedTime = 1;
}
export function concurrentEdit() {
  if (storedTime === 0) storedTime = 2;
}
export function earlierSaveByWriter() {
  if (storedTime === 0) {
    sameWriter = true;
    storedTime = 2;
  }
}
export function newerEdit() {
  if (storedTime === 0) storedTime = 3;
}
export function retry() {
  if (storedTime > 0 && !retried) {
    wrote = canRetryReplyEdit(storedTime, 2, sameWriter);
    retried = true;
  }
}
export function preserveConcurrentEdit() {
  return !retried || wrote === (storedTime === 1 || sameWriter);
}
