import { shouldRetryMailboxSignal } from "../../apps/desktop/src/mail-engine/mailbox-signal-policy.ts";

let stopped = false;
let timedOut = false;
let abortError = false;

export function stop() {
  stopped = true;
}

export function timeout() {
  timedOut = true;
}

export function rejectWithAbort() {
  abortError = true;
}

export function retryOnlyLiveFollowers() {
  const retry = shouldRetryMailboxSignal({ stopped, timedOut, abortError });
  if (stopped) return !retry;
  if (timedOut) return retry;
  return retry !== abortError;
}
