import { draftMessageIdsForDelivery } from "../../apps/web/utils/mail-engine/compose-policy.ts";

const limit = 52;
let latest = 0;
let opened = -1;
export function autosave() {
  if (latest < limit) latest += 1;
}
export function open() {
  if (opened === -1) opened = latest;
}
export function preserveOpenedCopy() {
  const ids = Array.from({ length: latest + 1 }, (_, i) => String(i));
  const kept = draftMessageIdsForDelivery(
    ids,
    opened < 0 ? undefined : String(opened),
  );
  return (
    kept.length === Math.min(ids.length, 50) &&
    (opened < 0 || kept.includes(String(opened))) &&
    kept.at(-1) === String(latest)
  );
}
