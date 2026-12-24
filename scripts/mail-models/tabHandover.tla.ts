import {
  shouldFollowerAcceptTabMessage,
  shouldOwnerHandleTabMessage,
  tabFollowerOnOwner,
  type TabFollowerStatus,
} from "../../apps/web/utils/mail-engine/tab-session-policy.ts";

let followerStatus: TabFollowerStatus = "connecting";
let connectedOwner: string | null = null;
let snapshotOwner = "none";
let delayedOwner1Snapshot = false;
let callForOwner2Queued = false;
let owner1HandledOwner2Call = false;
let staleSnapshotAccepted = false;

export function connectOwner1() {
  const decision = tabFollowerOnOwner(
    followerStatus,
    connectedOwner,
    "owner-1",
  );
  if (decision === "connect") {
    followerStatus = "connected";
    connectedOwner = "owner-1";
    delayedOwner1Snapshot = true;
  }
}

export function handoverToOwner2() {
  const decision = tabFollowerOnOwner(
    followerStatus,
    connectedOwner,
    "owner-2",
  );
  if (decision === "handover") {
    connectedOwner = "owner-2";
    callForOwner2Queued = true;
  }
}

export function owner2SendsSnapshot() {
  if (
    connectedOwner === "owner-2" &&
    shouldFollowerAcceptTabMessage(connectedOwner, true, "owner-2")
  ) {
    snapshotOwner = "owner-2";
  }
}

export function delayedOwner1SnapshotArrives() {
  if (!delayedOwner1Snapshot) return;
  delayedOwner1Snapshot = false;
  if (
    shouldFollowerAcceptTabMessage(
      connectedOwner,
      connectedOwner === "owner-2",
      "owner-1",
    )
  ) {
    snapshotOwner = "owner-1";
    if (connectedOwner !== "owner-1" || followerStatus === "disposed") {
      staleSnapshotAccepted = true;
    }
  }
}

export function delayedLegacySnapshotArrives() {
  if (!delayedOwner1Snapshot || connectedOwner !== "owner-2") return;
  delayedOwner1Snapshot = false;
  if (shouldFollowerAcceptTabMessage(connectedOwner, true, undefined)) {
    snapshotOwner = "legacy";
    staleSnapshotAccepted = true;
  }
}

export function owner1SeesOwner2Call() {
  if (!callForOwner2Queued) return;
  callForOwner2Queued = false;
  if (shouldOwnerHandleTabMessage("owner-1", "owner-2")) {
    owner1HandledOwner2Call = true;
  }
}

export function disposeFollower() {
  if (followerStatus !== "disposed") {
    followerStatus = "disposed";
    connectedOwner = null;
  }
}

export function fencedOwnerTraffic() {
  if (owner1HandledOwner2Call) return false;
  if (staleSnapshotAccepted) return false;
  if (followerStatus === "connecting" && snapshotOwner !== "none") return false;
  return true;
}
