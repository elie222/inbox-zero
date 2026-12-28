import { mailboxSignalClose, mailboxSignalRetry } from "../../apps/desktop/src/mail-engine/mailbox-signal-policy.ts";

let stopped = false;
let timedOut = false;
let outcome: "failed" | "aborted" | "early" | "closed" = "failed";

export function stop() {
  stopped = true;
}

export function timeout() {
  timedOut = true;
}

export function rejectWithAbort() {
  outcome = "aborted";
}

export function closeAfterReady() {
  outcome = "early";
}

export function rotateHealthyStream() {
  outcome = "closed";
}

export function retryOnlyLiveFollowers() {
  const retry = mailboxSignalRetry({
    stopped,
    timedOut,
    outcome: outcome === "early" || outcome === "closed"
      ? mailboxSignalClose(outcome === "early" ? 59_999 : 60_000)
      : outcome,
  });
  if (stopped) return retry === "stop";
  if (timedOut || outcome === "failed" || outcome === "early") return retry === "backoff";
  if (outcome === "closed") return retry === "reconnect";
  return retry === "stop";
}
