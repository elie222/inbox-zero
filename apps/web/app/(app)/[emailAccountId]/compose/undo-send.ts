import type { I18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { toast } from "sonner";
import { toastError, toastSuccess, toastUndo } from "@/components/Toast";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import type { MailClient } from "@inboxzero/mail-core/engine";
import type { OperationStatus } from "@inboxzero/mail-core/operations";

export const UNDO_SEND_DELAY_MS = 10_000;
const UNDO_SEND_TOAST_ID = "undo-send";
const SENT_TOAST_DURATION_MS = 6000;
// The server holds the send while it is executing or verifying, so undo stays
// open until the send leaves it or the window ends.
const UNDOABLE_STATUSES = new Set<OperationStatus>([
  "preparing",
  "queued",
  "executing",
  "verifying",
  "retry_wait",
]);

type UndoClient = Pick<MailClient, "cancelOperation" | "observeOperation">;

type PendingUndoSend = {
  i18n: I18n;
  client: UndoClient;
  operationId: string;
  emailAccountId: string;
  restoreComposer: () => void;
  status: "offered" | "cancelling";
  holdUntil: number;
  release: () => void;
  toastId: string;
};

let pending: PendingUndoSend | null = null;

export function getUndoSendHoldUntil(online: boolean, now = Date.now()) {
  return online ? now + UNDO_SEND_DELAY_MS : undefined;
}

export function beginUndoSend({
  i18n,
  client,
  operationId,
  emailAccountId,
  restoreComposer,
  holdUntil,
}: {
  client: UndoClient;
  operationId: string;
  emailAccountId: string;
  restoreComposer: () => void;
  holdUntil: number;
  i18n: I18n;
}) {
  const duration = holdUntil - Date.now();
  if (duration <= 0) return;
  releasePreviousOffer();
  const handle = client.observeOperation({
    accountId: emailAccountId,
    operationId,
  });
  let unsubscribe = () => {};
  const toastId = undoSendToastId(operationId);
  const current: PendingUndoSend = {
    i18n,
    client,
    operationId,
    emailAccountId,
    restoreComposer,
    status: "offered",
    holdUntil,
    toastId,
    release: () => {
      clearTimeout(timeout);
      unsubscribe();
      handle.close();
    },
  };
  const timeout = setTimeout(() => {
    // An attempt started in time still needs an outcome. Keep observing it
    // while the server responds, without offering another undo.
    if (current.status === "cancelling") toast.dismiss(current.toastId);
    else clearUndoSendOffer(current);
  }, duration);
  pending = current;
  const inspect = () => {
    if (pending !== current) return;
    const status = handle.getSnapshot().data?.status;
    if (status && !UNDOABLE_STATUSES.has(status)) clearUndoSendOffer(current);
  };
  unsubscribe = handle.subscribe(inspect);
  toastUndo({
    id: toastId,
    message: t(i18n)`Email sent!`,
    shortcut: getShortcutHint("undo"),
    duration,
    // A dismissed toast can still fire during its exit animation, after a
    // newer send has taken over.
    onUndo: async () => {
      if (pending === current) await undoPendingSend();
    },
  });
  inspect();
}

/** Confirms a send that went out, with View when it can be shown, or closes the toast. */
export function finishUndoSendToast(
  operationId: string,
  outcome: { sent: false } | { sent: true; onView: (() => void) | null },
  i18n: I18n,
) {
  if (
    pending?.operationId === operationId &&
    (outcome.sent || pending.status !== "cancelling")
  ) {
    pending.release();
    pending = null;
  }
  const toastId = undoSendToastId(operationId);
  if (!outcome.sent) {
    toast.dismiss(toastId);
    return;
  }
  toastSuccess({
    id: toastId,
    description: t(i18n)`Email sent!`,
    duration: SENT_TOAST_DURATION_MS,
    action: outcome.onView
      ? { label: t(i18n)`View`, onClick: outcome.onView }
      : undefined,
  });
}

export async function undoPendingSend() {
  const current = pending;
  if (!current || current.status === "cancelling") return false;
  if (Date.now() >= current.holdUntil) {
    clearUndoSendOffer(current);
    return false;
  }
  current.status = "cancelling";
  const result = await current.client
    .cancelOperation({
      accountId: current.emailAccountId,
      operationId: current.operationId,
    })
    .catch(() => ({ status: "unavailable" as const }));
  if (result.status === "unavailable") {
    if (pending !== current) return false;
    if (Date.now() >= current.holdUntil) {
      clearUndoSendOffer(current);
      toastError({
        title: t(current.i18n)`Couldn't undo send`,
        description: t(current.i18n)`Check Sent`,
      });
      return false;
    }
    // The send is still held, so the user can try again within the window.
    current.status = "offered";
    toastError({
      description: t(
        current.i18n,
      )`Couldn't reach the server to undo. Try again.`,
    });
    return false;
  }
  if (pending === current) {
    pending = null;
    current.release();
    toast.dismiss(current.toastId);
  } else if (result.status !== "cancelled") return false;
  if (result.status !== "cancelled") {
    toastError({
      description:
        result.status === "too_late"
          ? t(current.i18n)`Too late to undo. This email was already sent.`
          : t(current.i18n)`Couldn't undo send`,
    });
    return false;
  }
  current.restoreComposer();
  return true;
}

function releasePreviousOffer() {
  const previous = pending;
  if (!previous) return;
  pending = null;
  previous.release();
  toast.dismiss(previous.toastId);
}

function clearUndoSendOffer(offer: PendingUndoSend) {
  if (pending !== offer) return;
  pending = null;
  offer.release();
  if (offer.status === "cancelling") {
    toast.dismiss(offer.toastId);
    return;
  }
  // Stays up without undo until finishUndoSendToast reports the outcome, so
  // the toast doesn't vanish and reappear when the send goes out.
  toastSuccess({
    id: offer.toastId,
    description: t(offer.i18n)`Email sent!`,
    duration: Number.POSITIVE_INFINITY,
  });
}

function undoSendToastId(operationId: string) {
  return `${UNDO_SEND_TOAST_ID}:${operationId}`;
}
