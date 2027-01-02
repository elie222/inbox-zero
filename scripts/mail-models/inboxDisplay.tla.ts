import { canDisplayInbox } from "../../apps/web/utils/mail-engine/mail-ui-policy.ts";

let accounts = false;
let settings = false;
let searchSettled = true;
let pending = true;
let rows = false;

export function loadAccounts() {
  accounts = true;
}

export function loadSettings() {
  settings = true;
}

export function editSearch() {
  searchSettled = false;
}

export function settleSearch() {
  searchSettled = true;
}

export function loadEmptyPage() {
  pending = false;
  rows = false;
}

export function loadMessages() {
  pending = false;
  rows = true;
}

export function refresh() {
  pending = true;
}

export function readyWhenRenderable() {
  const visible = canDisplayInbox({
    hasAccounts: accounts,
    hasSettings: settings,
    searchSettled,
    hasRows: rows,
    isLoading: pending,
  });
  if (!accounts || !settings || !searchSettled) return !visible;
  if (pending && !rows) return !visible;
  return visible;
}
