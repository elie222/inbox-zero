import { replySaveConflict } from "../../apps/web/utils/mail-engine/compose-policy.ts";

let row = "unknown";
let attempt = 0;
let action = "waiting";
export function disappeared() {
  if (row === "unknown") row = "missing";
}
export function anotherWriter() {
  if (row === "unknown") row = "present";
}
export function conflict() {
  if (row !== "unknown" && action === "waiting") {
    action = replySaveConflict(attempt, row === "missing");
  }
}
export function raceAgain() {
  if (action === "create" || action === "compare") {
    attempt += 1;
    action = "waiting";
    row = "unknown";
  }
}
export function boundedRetry() {
  if (attempt > 2) return false;
  if (action === "waiting") return true;
  if (attempt === 2) return action === "refuse";
  if (row === "missing") return action === "create";
  return action === "compare";
}
