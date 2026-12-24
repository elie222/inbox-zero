import {
  shouldWorkerHandleRequest,
  shouldWorkerPostSnapshot,
  workerStartAction,
  type WorkerSessionKind,
} from "../../apps/web/utils/mail-engine/tab-session-policy.ts";

let stateKind: WorkerSessionKind = "idle";
let activeAccount: string | undefined;
let activeHandleId = 0;
let handle1Created = false;
let handle2Created = false;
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

export function observeFirst() {
  if (shouldWorkerHandleRequest(stateKind) && !handle1Created) {
    if (stateKind !== "running") invalidWorkRan = true;
    handle1Created = true;
    activeHandleId = 1;
  }
}

export function observeReplace() {
  if (
    shouldWorkerHandleRequest(stateKind) &&
    handle1Created &&
    !handle2Created
  ) {
    if (stateKind !== "running") invalidWorkRan = true;
    handle2Created = true;
    activeHandleId = 2;
  }
}

export function unobserve() {
  if (shouldWorkerHandleRequest(stateKind) && activeHandleId !== 0) {
    activeHandleId = 0;
  }
}

export function emitFromHandle1() {
  if (!handle1Created) return;
  if (shouldWorkerPostSnapshot(stateKind, activeHandleId === 1)) {
    if (stateKind !== "running" || activeHandleId !== 1) leakedSnapshot = true;
  }
}

export function emitFromHandle2() {
  if (!handle2Created) return;
  if (shouldWorkerPostSnapshot(stateKind, activeHandleId === 2)) {
    if (stateKind !== "running" || activeHandleId !== 2) leakedSnapshot = true;
  }
}

export function beginClose() {
  if (stateKind === "running") {
    stateKind = "closing";
    activeHandleId = 0;
  }
}

export function finishClose() {
  if (stateKind === "closing") {
    stateKind = "idle";
    activeAccount = undefined;
    handle1Created = false;
    handle2Created = false;
  }
}

export function fencedWorkerSession() {
  if (accountSwitchedWhileActive) return false;
  if (invalidWorkRan) return false;
  if (leakedSnapshot) return false;
  if (stateKind === "idle" && activeHandleId !== 0) return false;
  return true;
}
