import {
  shouldWorkerHandleRequest,
  shouldWorkerPostSnapshot,
  workerStartAction,
  type WorkerSessionKind,
} from "../../apps/web/utils/mail-engine/tab-session-policy.ts";

let stateKind: WorkerSessionKind = "idle";
let activeAccount: string | undefined;
let handleOpen = false;
let accountSwitchedWhileActive = false;
let invalidWorkRan = false;
let leakedSnapshot = false;

export function startA() {
  const action = workerStartAction(stateKind, activeAccount, "A");
  if (action === "start" && stateKind === "idle") {
    stateKind = "starting";
    activeAccount = "A";
  }
}

export function startB() {
  const action = workerStartAction(stateKind, activeAccount, "B");
  if (action === "start") {
    if (activeAccount === "A") accountSwitchedWhileActive = true;
    stateKind = "starting";
    activeAccount = "B";
  }
}

export function finishStart() {
  if (stateKind === "starting") stateKind = "running";
}

export function failStart() {
  if (stateKind === "starting") {
    stateKind = "idle";
    activeAccount = undefined;
  }
}

export function observe() {
  if (shouldWorkerHandleRequest(stateKind)) {
    if (stateKind !== "running") invalidWorkRan = true;
    handleOpen = true;
  }
}

export function unobserve() {
  if (shouldWorkerHandleRequest(stateKind)) {
    handleOpen = false;
  }
}

export function emitSnapshot() {
  if (shouldWorkerPostSnapshot(stateKind, handleOpen)) {
    if (stateKind !== "running" || !handleOpen) leakedSnapshot = true;
  }
}

export function beginClose() {
  if (stateKind === "running") {
    stateKind = "closing";
    handleOpen = false;
  }
}

export function finishClose() {
  if (stateKind === "closing") {
    stateKind = "idle";
    activeAccount = undefined;
  }
}

export function fencedWorkerSession() {
  if (accountSwitchedWhileActive) return false;
  if (invalidWorkRan) return false;
  if (leakedSnapshot) return false;
  if (stateKind === "idle" && handleOpen) return false;
  return true;
}
