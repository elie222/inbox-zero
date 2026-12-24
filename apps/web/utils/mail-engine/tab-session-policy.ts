export type TabFollowerStatus = "connecting" | "connected" | "disposed";
export type WorkerSessionKind = "idle" | "starting" | "running" | "closing";

// Every routed tab message from current builds carries the ownerId it targets
// or originates from so delayed broadcasts from a retiring owner cannot corrupt
// a follower after handover. Undefined ownerId stays accepted for tabs left open
// across a rolling deploy.
export function shouldOwnerHandleTabMessage(
  activeOwnerId: string | null,
  targetOwnerId: string | undefined,
) {
  return (
    activeOwnerId !== null &&
    (targetOwnerId === undefined || targetOwnerId === activeOwnerId)
  );
}

export function shouldFollowerAcceptTabMessage(
  connectedOwnerId: string | null,
  ownerFenced: boolean,
  messageOwnerId: string | undefined,
) {
  if (connectedOwnerId === null) return false;
  if (ownerFenced) return messageOwnerId === connectedOwnerId;
  return messageOwnerId === undefined || messageOwnerId === connectedOwnerId;
}

export function tabFollowerOnOwner(
  status: TabFollowerStatus,
  currentOwnerId: string | null,
  nextOwnerId: string,
): "ignore" | "connect" | "handover" {
  if (status === "disposed") return "ignore";
  if (status === "connected") {
    return currentOwnerId === nextOwnerId ? "ignore" : "handover";
  }
  return "connect";
}

export function workerStartAction(
  stateKind: WorkerSessionKind,
  activeAccount: string | undefined,
  nextAccountId: string,
): "reject_mismatch" | "reuse" | "start" {
  if (activeAccount !== undefined && activeAccount !== nextAccountId) {
    return "reject_mismatch";
  }
  if (stateKind === "running") return "reuse";
  return "start";
}

export function shouldWorkerHandleRequest(stateKind: WorkerSessionKind) {
  return stateKind === "running";
}

export function shouldWorkerPostSnapshot(
  stateKind: WorkerSessionKind,
  handleActive: boolean,
) {
  return stateKind === "running" && handleActive;
}
