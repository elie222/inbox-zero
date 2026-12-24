import { replyEditRetry } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let storedTime = 0;
let sameWriter = false;
let retried = false;
let backup = false;
export function pageExit() {
  if (!retried) backup = true;
}
let decision = "waiting";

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
    decision = replyEditRetry(storedTime, 2, sameWriter, backup ? "backup" : "live");
    retried = true;
  }
}
export function preserveConcurrentEdit() {
  if (!retried) return true;
  if (sameWriter) return decision === (backup ? "merge" : "incoming");
  if (storedTime === 1) return decision === "merge";
  return decision === "refuse";
}
