import { newestAvailableCopy } from "../../apps/web/utils/mail-engine/compose-policy.ts";
let saved = 0;
let original = true;
let first = false;
let second = false;

export function save() {
  if (saved < 2) saved += 1;
}
export function syncFirst() {
  if (saved >= 1) first = true;
}
export function syncSecond() {
  if (saved === 2) second = true;
}
export function removeOriginal() {
  if (saved >= 1) original = false;
}
export function removeFirst() {
  if (saved === 2) first = false;
}
export function oneEditor() {
  const available = new Set<string>();
  if (original) available.add("original");
  if (first) available.add("first");
  if (second) available.add("second");
  const selected = newestAvailableCopy(
    ["original", "first", "second"],
    available,
  );
  if (second) return selected === "second";
  if (first) return selected === "first";
  if (original) return selected === "original";
  return selected === undefined;
}
