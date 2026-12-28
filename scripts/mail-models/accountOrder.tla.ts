import {
  afterAccountOrderRead,
  shouldStartAccountOrderRead,
} from "../../apps/desktop/src/account-order-policy.ts";

let phase = "waiting";
let saves = 1;
let covered = 0;
let readId = 0;
let lastSuccess = 0;
let fallbackId = 0;
let wrongDecision = false;

export function saveInAnotherWindow() {
  if (phase !== "done" && saves < 3) saves++;
}

export function cooldownExpires() {
  if (phase !== "waiting" && phase !== "retryWait") return;
  const retrying = phase === "retryWait";
  const queued = saves > covered;
  if (!shouldStartAccountOrderRead(retrying, queued)) {
    phase = "waiting";
    return;
  }
  // A pending save gets its own first attempt, not the previous save's retry.
  if (retrying && queued) wrongDecision = true;
  covered = saves;
  readId++;
  phase = retrying ? "retrying" : "reading";
}

export function readSucceeds() {
  settle(true);
}

export function readFails() {
  settle(false);
}

export function confirmLatestSave() {
  if (wrongDecision || readId > 2 * saves) return false;
  if (phase === "waiting" && saves === covered) return false;
  if (phase === "done") return covered === saves;
  return fallbackId === lastSuccess;
}

function settle(success: boolean) {
  if (phase !== "reading" && phase !== "retrying") return;
  const action = afterAccountOrderRead({
    order: success ? { ids: ["a"], readId } : null,
    fallback: fallbackId ? { ids: ["a"], readId: fallbackId } : undefined,
    queued: saves > covered,
    retrying: phase === "retrying",
  });
  if (success) lastSuccess = readId;
  if (action.kind === "yield") {
    fallbackId = action.fallback?.readId ?? 0;
    phase = "waiting";
  } else if (action.kind === "retry") {
    if (phase !== "reading" || success || saves !== covered)
      wrongDecision = true;
    phase = "retryWait";
  } else {
    const result = action.confirmation;
    const published = result.ids === null ? 0 : result.readId;
    if (!success && phase === "reading") wrongDecision = true;
    if (published !== lastSuccess) wrongDecision = true;
    if (result.retryLocally !== (lastSuccess !== readId)) wrongDecision = true;
    phase = "done";
  }
}
