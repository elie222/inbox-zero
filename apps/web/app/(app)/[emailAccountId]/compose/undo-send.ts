import { canRetryUndo } from "@/utils/mail-engine/compose-policy";
import type { I18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { toast } from "sonner";
import {
  toastError,
  toastInfo,
  toastSuccess,
  toastUndo,
} from "@/components/Toast";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import type { MailClient } from "@inboxzero/mail-core/engine";
import {
  HELD_SEND_CANCEL_TIMEOUT_MS,
  type OperationStatus,
} from "@inboxzero/mail-core/operations";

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
  state:
    | { status: "offered" | "closed" | "cancelled" }
    | { status: "cancelling"; result: Promise<boolean> }
    | {
        status: "uncertain" | "failed";
        result: Promise<boolean>;
        warning?: string | number;
      }
    | { status: "unconfirmed"; warning?: string | number };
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
  const toastId = undoSendToastId(operationId);
  if (duration <= 0)
    return {
      pendingCancellation: () => undefined,
      finish(outcome: SendOutcome) {
        return finishUndoSend(toastId, outcome, i18n);
      },
    };
  if (pending) dismissOffer(pending);
  const handle = client.observeOperation({
    accountId: emailAccountId,
    operationId,
  });
  let unsubscribe = () => {};
  const current: PendingUndoSend = {
    i18n,
    client,
    operationId,
    emailAccountId,
    restoreComposer,
    state: { status: "offered" },
    holdUntil,
    toastId,
    release: () => {
      clearTimeout(timeout);
      unsubscribe();
      handle.close();
    },
  };
  const timeout = setTimeout(() => clearUndoSendOffer(current), duration);
  pending = current;
  const inspect = () => {
    if (pending !== current) return;
    const status = handle.getSnapshot().data?.status;
    if (status && !UNDOABLE_STATUSES.has(status)) {
      if (status === "succeeded") clearUndoSendOffer(current);
      else dismissOffer(current);
      settleUndo(current, status);
    }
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
  return {
    pendingCancellation() {
      if (current.state.status === "unconfirmed") return Promise.resolve(false);
      if (!("result" in current.state)) return;
      toastInfo({
        id: toastId,
        title: t(i18n)`Cancelling`,
        description: t(i18n)`Pending confirmation`,
      });
      return current.state.result;
    },
    finish(outcome: SendOutcome) {
      releaseOffer(current);
      return finishUndoSend(toastId, outcome, i18n, current);
    },
  };
}

type SendOutcome =
  | { status: "sent"; onView: (() => void) | null }
  | { status: "uncertain"; ownsNotification: boolean }
  | { status: "failed" | "pending" | "cancelled" | "held" };

function settleUndo(
  current: PendingUndoSend,
  observed: OperationStatus | SendOutcome["status"],
) {
  // Auth blocks delivery, but the server can still cancel a held send.
  const status = observed === "blocked_auth" ? "pending" : observed;
  if (current.state.status === "unconfirmed") {
    if (status === "pending" || status === "uncertain" || status === "failed")
      return "complete" as const;
    if (status === "cancelled") restoreCancelledSend(current);
  }
  if ("result" in current.state) {
    // Polling can project the server's cancellation as a failed send
    // before the cancellation request itself confirms it.
    if (status === "uncertain" || status === "failed") {
      current.state = { status, result: current.state.result };
      return "unresolved" as const;
    }
    if (status === "pending") return "unresolved" as const;
    if (status === "cancelled") restoreCancelledSend(current);
  }
  if (current.state.status === "cancelled") return "undone" as const;
  current.state = { status: "closed" };
  return "complete" as const;
}

function finishUndoSend(
  toastId: string,
  outcome: SendOutcome,
  i18n: I18n,
  current?: PendingUndoSend,
) {
  const result = current ? settleUndo(current, outcome.status) : "complete";
  if (outcome.status !== "sent" || result === "undone") {
    toast.dismiss(toastId);
    if (result === "undone") return result;
    if (outcome.status === "uncertain") {
      // Warn even if cancellation never answers. Only a confirmed undo keeps
      // the draft once the cancellation request settles.
      const warning = outcome.ownsNotification
        ? toastError({
            description: t(
              i18n,
            )`This reply may have been sent. Check Sent before retrying.`,
          })
        : undefined;
      if (
        current?.state.status === "unconfirmed" ||
        current?.state.status === "uncertain"
      ) {
        if (current.state.warning !== undefined)
          toast.dismiss(current.state.warning);
        current.state.warning = warning;
      }
    }
    if (!current || !("result" in current.state)) return result;
    return current.state.result.then((cancelled) => {
      if (!cancelled) return "complete" as const;
      return "undone" as const;
    });
  }
  toastSuccess({
    id: toastId,
    description: t(i18n)`Email sent!`,
    duration: SENT_TOAST_DURATION_MS,
    action: outcome.onView
      ? { label: t(i18n)`View`, onClick: outcome.onView }
      : undefined,
  });
  return result;
}

export async function undoPendingSend() {
  const current = pending;
  if (
    !current ||
    (current.state.status !== "offered" &&
      current.state.status !== "unconfirmed")
  )
    return false;
  if (Date.now() >= current.holdUntil) {
    clearUndoSendOffer(current);
    return false;
  }
  if (
    current.state.status === "unconfirmed" &&
    current.state.warning !== undefined
  )
    toast.dismiss(current.state.warning);
  const result = cancelSend(current);
  current.state = { status: "cancelling", result };
  return result;
}

async function cancelSend(current: PendingUndoSend) {
  // A stalled worker may never relay the engine's timeout. Allow time for
  // the engine to persist a confirmed cancellation before giving up locally.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ status: "timedOut" }>((resolve) => {
    timer = setTimeout(
      () => resolve({ status: "timedOut" }),
      HELD_SEND_CANCEL_TIMEOUT_MS + 5000,
    );
  });
  const request = current.client
    .cancelOperation({
      accountId: current.emailAccountId,
      operationId: current.operationId,
    })
    .catch(() => ({ status: "unavailable" as const }));
  const result = await Promise.race([request, deadline]).finally(() =>
    clearTimeout(timer),
  );
  if (!("result" in current.state)) return current.state.status === "cancelled";
  if (result.status === "cancelled") {
    dismissOffer(current);
    restoreCancelledSend(current);
    return true;
  }
  if (
    result.status === "unavailable" &&
    canRetryUndo(pending === current, Date.now(), current.holdUntil)
  ) {
    const warning = toastError({
      description: t(
        current.i18n,
      )`Couldn't reach the server to undo. Try again.`,
    });
    current.state = { status: "unconfirmed", warning };
    return false;
  }
  dismissOffer(current);
  const deliveryReported = current.state.status !== "cancelling";
  if (result.status === "unavailable" || result.status === "timedOut") {
    const warning =
      current.state.status === "cancelling"
        ? reportUnconfirmedUndo(current.i18n)
        : current.state.warning;
    current.state = { status: "unconfirmed", warning };
    if (result.status === "timedOut") {
      // The worker can still be committing a cancellation the server accepted.
      request.then((late) => {
        if (current.state.status !== "unconfirmed") return;
        if (late.status === "cancelled") restoreCancelledSend(current);
        else if (late.status !== "unavailable")
          current.state = { status: "closed" };
      });
    }
    return false;
  }
  current.state = { status: "closed" };
  if (deliveryReported) return false;
  toastError({
    description:
      result.status === "too_late"
        ? t(current.i18n)`Too late to undo. This email was already sent.`
        : t(current.i18n)`Couldn't undo send`,
  });
  return false;
}

function restoreCancelledSend(current: PendingUndoSend) {
  if ("warning" in current.state && current.state.warning !== undefined)
    toast.dismiss(current.state.warning);
  // A newer draft can prevent reopening the composer. The cancellation
  // still supersedes the earlier warning, even if recovery cannot proceed.
  if (current.state.status === "unconfirmed")
    toastSuccess({ description: t(current.i18n)`Send cancelled` });
  current.state = { status: "cancelled" };
  current.restoreComposer();
}

function reportUnconfirmedUndo(i18n: I18n) {
  return toastError({
    title: t(i18n)`Couldn't undo send`,
    description: t(i18n)`Check Sent`,
  });
}

function dismissOffer(offer: PendingUndoSend) {
  if (releaseOffer(offer)) toast.dismiss(offer.toastId);
}

function releaseOffer(offer: PendingUndoSend) {
  if (pending !== offer) return false;
  pending = null;
  offer.release();
  return true;
}

function clearUndoSendOffer(offer: PendingUndoSend) {
  if (!releaseOffer(offer)) return;
  if (
    offer.state.status === "cancelling" ||
    offer.state.status === "unconfirmed"
  ) {
    toast.dismiss(offer.toastId);
    return;
  }
  // Stays up without undo until finishUndoSend reports the outcome, so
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
