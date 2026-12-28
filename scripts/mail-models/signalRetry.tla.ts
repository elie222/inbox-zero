import { mailboxSignalRetry } from "../../apps/desktop/src/mail-engine/mailbox-signal-policy.ts";

let stopped = false;
let timedOut = false;
let outcome: "failed" | "aborted" | "closed" = "failed";

export function stop() {
  stopped = true;
}

export function timeout() {
  timedOut = true;
}

export function rejectWithAbort() {
  outcome = "aborted";
}

export function closeAfterEvent() {
  outcome = "closed";
}

export function retryOnlyLiveFollowers() {
  const retry = mailboxSignalRetry({ stopped, timedOut, outcome });
  if (stopped) return retry === "stop";
  if (timedOut || outcome === "failed") return retry === "backoff";
  if (outcome === "closed") return retry === "reconnect";
  return retry === "stop";
}
