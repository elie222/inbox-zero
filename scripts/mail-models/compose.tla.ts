import {
  claimComposeAction,
  type ComposeAction,
} from "../../apps/web/utils/mail-engine/compose-policy.ts";

let owner: ComposeAction | null = null;
let invalid = false;

export function send() {
  start("send");
}
export function discard() {
  start("discard");
}
export function popOut() {
  start("popOut");
}
export function finish() {
  owner = null;
}

export function exclusive() {
  return !invalid;
}

function start(next: ComposeAction) {
  const claimed = claimComposeAction(owner, next);
  invalid = owner === null ? claimed !== next : claimed !== null;
  if (claimed) owner = claimed;
}
