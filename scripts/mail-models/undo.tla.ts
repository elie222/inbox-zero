import { canRetryUndo } from "../../apps/web/utils/mail-engine/compose-policy.ts";
let ownsOffer = true;
let expired = false;
let cancelling = false;
let retry = false;
let missedRetry = false;
export function undo() {
  if (ownsOffer && !expired) {
    cancelling = true;
    retry = false;
  }
}
export function expire() {
  expired = true;
  retry = false;
}
export function replaceOrSettle() {
  ownsOffer = false;
  retry = false;
}
export function unavailable() {
  if (cancelling) {
    cancelling = false;
    retry = canRetryUndo(ownsOffer, expired ? 10 : 9, 10);
    missedRetry = ownsOffer && !expired && !retry;
  }
}
export function retryOnlyWhileHeld() {
  return !missedRetry && (!retry || (ownsOffer && !expired));
}
