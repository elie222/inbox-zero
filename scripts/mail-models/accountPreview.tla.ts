import {
  acceptsAccountOrder,
  retireAccountPreview,
} from "../../apps/web/utils/account-order-preview.ts";

let saves = 0;
let owner = 0;
// biome-ignore lint/complexity/noUselessUndefined lint/complexity/noUselessUndefinedInitialization: TLA-ts treats an uninitialized variable as an arbitrary input.
let previewRead: number | undefined = undefined;
// biome-ignore lint/complexity/noUselessUndefined lint/complexity/noUselessUndefinedInitialization: TLA-ts treats an uninitialized variable as an arbitrary input.
let firstRead: number | undefined = undefined;
let reads = 0;
let saveAtFirstRead = 0;
let saveAtLastRead = 0;
let refreshedAfter = -1;
let wrongDecision = false;

export function drop() {
  if (saves === 2) return;
  saves++;
  owner = saves;
  previewRead = undefined;
}

export function startDesktopRead() {
  if (reads === 2) return;
  reads++;
  if (firstRead === undefined) firstRead = reads;
  if (owner && previewRead === undefined) previewRead = reads;
  // Snapshot the drop history independently of the two read thresholds.
  if (reads === 1) saveAtFirstRead = saves;
  saveAtLastRead = saves;
}

export function localRefreshCompletes() {
  if (refreshedAfter !== -1) return;
  refreshedAfter = reads;
  firstRead = undefined;
}

export function confirmLatest() {
  if (reads) confirm(reads, saveAtLastRead, false, true);
}

export function confirmFallback() {
  if (reads === 2) confirm(1, saveAtFirstRead, false, true);
}

export function interruptLocalRead() {
  if (reads) confirm(reads, saveAtLastRead, true, true);
}

export function membershipChanged() {
  if (reads) confirm(reads, saveAtLastRead, false, false);
}

export function rejectFirstSave() {
  settle(1);
}

export function rejectSecondSave() {
  if (saves === 2) settle(2);
}

export function firstWatchdogExpires() {
  settle(1);
}

export function secondWatchdogExpires() {
  if (saves === 2) settle(2);
}

export function protectAccountPreview() {
  return !wrongDecision && (owner === 0 || owner === saves);
}

function settle(key: number) {
  if (!owner) return;
  const retire = retireAccountPreview(
    { key: owner, firstRead: previewRead },
    { kind: "settle", key },
  );
  if (retire !== (key === saves)) wrongDecision = true;
  if (retire) owner = 0;
}

function confirm(
  readId: number,
  saveAtStart: number,
  interrupted: boolean,
  sameAccounts: boolean,
) {
  const accept = acceptsAccountOrder(
    firstRead,
    readId,
    interrupted,
    sameAccounts,
  );
  const fresh = readId > refreshedAfter && !interrupted && sameAccounts;
  if (accept !== fresh) wrongDecision = true;
  if (!accept || !owner) return;
  const retire = retireAccountPreview(
    { key: owner, firstRead: previewRead },
    { kind: "confirmation", readId },
  );
  if (retire !== (saveAtStart === saves)) wrongDecision = true;
  if (retire) owner = 0;
}
