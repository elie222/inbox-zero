import { setupI18n } from "@lingui/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OperationState } from "@inboxzero/mail-core/operations";
import type { QueryHandle } from "@inboxzero/mail-core/queries";
import {
  beginUndoSend,
  getUndoSendHoldUntil,
  undoPendingSend,
  UNDO_SEND_DELAY_MS,
} from "./undo-send";

const notifications = vi.hoisted(() => ({
  dismiss: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  toastUndo: vi.fn(),
}));

vi.mock("@/components/Toast", () => ({
  toastError: notifications.toastError,
  toastInfo: notifications.toastInfo,
  toastSuccess: notifications.toastSuccess,
  toastUndo: notifications.toastUndo,
}));
vi.mock("sonner", () => ({
  toast: { dismiss: notifications.dismiss },
}));
vi.mock("@/lib/shortcuts/registry", () => ({
  getShortcutHint: () => "z",
}));

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("undo send", () => {
  beforeEach(async () => {
    await undoPendingSend();
    vi.clearAllMocks();
  });

  it("holds online sends for 10 seconds and skips the delay when offline", () => {
    expect(getUndoSendHoldUntil(false, 1000)).toBeUndefined();
    expect(getUndoSendHoldUntil(true, 1000)).toBe(11_000);
  });

  it("restores the composer when undo cancels a held send", async () => {
    const restoreComposer = vi.fn();
    const { client, handle } = createClient();
    const holdUntil = Date.now() + UNDO_SEND_DELAY_MS;
    beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil,
      restoreComposer,
    });

    const toast = notifications.toastUndo.mock.calls[0]?.[0];
    expect(toast).toEqual({
      duration: expect.any(Number),
      id: "undo-send:mutation",
      message: "Email sent!",
      onUndo: expect.any(Function),
      shortcut: "z",
    });
    expect(toast.duration).toBeGreaterThan(0);
    expect(toast.duration).toBeLessThanOrEqual(UNDO_SEND_DELAY_MS);
    await expect(undoPendingSend()).resolves.toBe(true);
    expect(client.cancelOperation).toHaveBeenCalledWith({
      accountId: "account",
      operationId: "mutation",
    });
    expect(restoreComposer).toHaveBeenCalledOnce();
    expect(notifications.dismiss).toHaveBeenCalledWith("undo-send:mutation");
    expect(handle.close).toHaveBeenCalled();
    await expect(undoPendingSend()).resolves.toBe(false);
  });

  it("does not offer undo after the hold has already expired", () => {
    beginUndoSend({
      i18n,
      client: createClient().client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() - 1,
      restoreComposer: vi.fn(),
    });

    expect(notifications.toastUndo).not.toHaveBeenCalled();
  });

  it("keeps undo open while the server holds the send", async () => {
    const restoreComposer = vi.fn();
    const { client, handle } = createClient();
    beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });

    handle.set("executing");
    handle.set("verifying");

    expect(notifications.dismiss).not.toHaveBeenCalled();
    await expect(undoPendingSend()).resolves.toBe(true);
    expect(client.cancelOperation).toHaveBeenCalledOnce();
    expect(restoreComposer).toHaveBeenCalledOnce();
  });

  it("drops undo once the send has gone out", async () => {
    const restoreComposer = vi.fn();
    const { client, handle } = createClient();
    beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });

    handle.set("succeeded");

    expectSentToastWithoutUndo();
    expect(handle.close).toHaveBeenCalled();
    await expect(undoPendingSend()).resolves.toBe(false);
    expect(client.cancelOperation).not.toHaveBeenCalled();
    expect(restoreComposer).not.toHaveBeenCalled();
    expect(notifications.toastError).not.toHaveBeenCalled();
  });

  it("drops undo when the hold elapses even if the toast stays open", async () => {
    vi.useFakeTimers();
    const now = 1_000_000;
    vi.setSystemTime(now);
    const { client, handle } = createClient();
    beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: now + UNDO_SEND_DELAY_MS,
      restoreComposer: vi.fn(),
    });

    await vi.advanceTimersByTimeAsync(UNDO_SEND_DELAY_MS);

    expectSentToastWithoutUndo();
    expect(handle.close).toHaveBeenCalled();
    await expect(undoPendingSend()).resolves.toBe(false);
    expect(client.cancelOperation).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("checks the deadline even when a background tab has delayed the timer", async () => {
    vi.useFakeTimers();
    try {
      const { client } = createClient();
      const holdUntil = Date.now() + UNDO_SEND_DELAY_MS;
      beginUndoSend({
        i18n,
        client,
        operationId: "mutation",
        emailAccountId: "account",
        holdUntil,
        restoreComposer: vi.fn(),
      });
      vi.setSystemTime(holdUntil);
      expect(await undoPendingSend()).toBe(false);
      expect(client.cancelOperation).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores a confirmed undo even when sync reports cancellation first", async () => {
    const { client, handle } = createClient();
    const restoreComposer = vi.fn();
    beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });
    const attempt = undoPendingSend();
    handle.set("cancelled");
    expect(await attempt).toBe(true);
    expect(restoreComposer).toHaveBeenCalledOnce();
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("honors an accepted undo when delivery becomes auth-blocked", async () => {
    const { client, handle } = createClient();
    const restoreComposer = vi.fn();
    const { finish } = beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });
    const attempt = undoPendingSend();
    handle.set("blocked_auth");
    const result = finish({ status: "pending" });
    expect(await attempt).toBe(true);
    expect(await result).toBe("undone");
    expect(restoreComposer).toHaveBeenCalledOnce();
  });

  it.each([
    100, 25_000,
  ])("recovers a polled cancellation after an unavailable response at %i ms", async (delay) => {
    vi.useFakeTimers();
    try {
      const { client } = createClient();
      const request = Promise.withResolvers<{ status: "unavailable" }>();
      client.cancelOperation.mockReturnValueOnce(request.promise);
      const restoreComposer = vi.fn();
      const { finish } = beginUndoSend({
        i18n,
        client,
        operationId: "mutation",
        emailAccountId: "account",
        holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
        restoreComposer,
      });
      const attempt = undoPendingSend();
      await vi.advanceTimersByTimeAsync(delay);
      request.resolve({ status: "unavailable" });
      expect(await attempt).toBe(false);
      expect(finish({ status: "cancelled" })).toBe("undone");
      expect(restoreComposer).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers to view the email once it has been sent", () => {
    const onView = vi.fn();
    const { finish } = beginExpiredSend();
    finish({ status: "sent", onView });

    const toast = notifications.toastSuccess.mock.calls[0]?.[0];
    expect(toast).toMatchObject({
      id: "undo-send:mutation",
      description: "Email sent!",
      action: { label: "View" },
    });
    expect(toast.duration).toBeLessThan(Number.POSITIVE_INFINITY);
    toast.action.onClick();
    expect(onView).toHaveBeenCalledOnce();
  });

  it("confirms a sent email even when it can't be viewed", () => {
    const { finish } = beginExpiredSend();
    finish({ status: "sent", onView: null });

    expect(notifications.dismiss).not.toHaveBeenCalled();
    expect(notifications.toastSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "undo-send:mutation",
        description: "Email sent!",
        action: undefined,
      }),
    );
  });

  it("closes the toast when the send didn't go out", () => {
    const { finish } = beginExpiredSend();
    finish({ status: "failed" });

    expect(notifications.dismiss).toHaveBeenCalledWith("undo-send:mutation");
    expect(notifications.toastSuccess).not.toHaveBeenCalled();
  });

  it("does not dismiss a later send's undo when an earlier hold elapses", async () => {
    vi.useFakeTimers();
    const now = 1_000_000;
    vi.setSystemTime(now);
    const first = createClient();
    const second = createClient();
    beginUndoSend({
      i18n,
      client: first.client,
      operationId: "first",
      emailAccountId: "account",
      holdUntil: now + UNDO_SEND_DELAY_MS,
      restoreComposer: vi.fn(),
    });

    await vi.advanceTimersByTimeAsync(4000);
    beginUndoSend({
      i18n,
      client: second.client,
      operationId: "second",
      emailAccountId: "account",
      holdUntil: now + 4000 + UNDO_SEND_DELAY_MS,
      restoreComposer: vi.fn(),
    });
    expect(first.handle.close).toHaveBeenCalled();
    expect(notifications.dismiss).toHaveBeenCalledWith("undo-send:first");
    expect(notifications.toastUndo.mock.calls[1]?.[0]?.id).toBe(
      "undo-send:second",
    );
    notifications.dismiss.mockClear();

    await vi.advanceTimersByTimeAsync(1000);
    expect(notifications.dismiss).not.toHaveBeenCalled();
    expect(second.handle.close).not.toHaveBeenCalled();

    await notifications.toastUndo.mock.calls[0]?.[0]?.onUndo();
    expect(second.client.cancelOperation).not.toHaveBeenCalled();

    await expect(undoPendingSend()).resolves.toBe(true);
    expect(second.client.cancelOperation).toHaveBeenCalledWith({
      accountId: "account",
      operationId: "second",
    });
    expect(first.client.cancelOperation).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("does not restore when the send has already started", async () => {
    const restoreComposer = vi.fn();
    const { client } = createClient({ cancelStatus: "too_late" });
    beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });

    await expect(undoPendingSend()).resolves.toBe(false);
    expect(restoreComposer).not.toHaveBeenCalled();
    expect(notifications.toastError).toHaveBeenCalledWith({
      description: "Too late to undo. This email was already sent.",
    });
    await expect(undoPendingSend()).resolves.toBe(false);
  });

  it.each([
    "unavailable",
    "too_late",
    "not_found",
  ] as const)("ignores a late %s after a non-sent settlement", async (cancelStatus) => {
    vi.useFakeTimers();
    try {
      const { client, handle } = createClient({ cancelStatus });
      const { finish } = beginUndoSend({
        i18n,
        client,
        operationId: "mutation",
        emailAccountId: "account",
        holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
        restoreComposer: vi.fn(),
      });
      const attempt = undoPendingSend();
      finish({ status: "failed" });
      expect(await attempt).toBe(false);
      await vi.advanceTimersByTimeAsync(UNDO_SEND_DELAY_MS);
      expect(handle.close).toHaveBeenCalledOnce();
      expect(notifications.toastSuccess).not.toHaveBeenCalled();
      expect(notifications.toastError).not.toHaveBeenCalled();
      expect(await undoPendingSend()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "cancelled",
    "unavailable",
  ] as const)("keeps the draft until an undo outlasting the watcher returns %s", async (status) => {
    const { client } = createClient();
    const request = Promise.withResolvers<{ status: typeof status }>();
    client.cancelOperation.mockReturnValueOnce(request.promise);
    const restoreComposer = vi.fn();
    const { pendingCancellation, finish } = beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });
    const attempt = undoPendingSend();
    const cancellation = pendingCancellation();
    expect(notifications.toastError).not.toHaveBeenCalled();
    expect(notifications.toastInfo).toHaveBeenCalledOnce();
    request.resolve({ status });
    expect(await cancellation).toBe(status === "cancelled");
    await attempt;
    expect(finish({ status: "pending" })).toBe(
      status === "cancelled" ? "undone" : "complete",
    );
    expect(restoreComposer).toHaveBeenCalledTimes(
      status === "cancelled" ? 1 : 0,
    );

    expect(notifications.toastError).toHaveBeenCalledTimes(
      status === "cancelled" ? 0 : 1,
    );
  });

  it.each([
    "cancelled",
    "sent",
  ] as const)("honors mailbox %s while the undo request is still in flight", async (status) => {
    const { client } = createClient();
    const request = Promise.withResolvers<{ status: "unavailable" }>();
    client.cancelOperation.mockReturnValueOnce(request.promise);
    const restoreComposer = vi.fn();
    const { finish } = beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });
    const attempt = undoPendingSend();
    const result = finish(
      status === "sent" ? { status, onView: null } : { status },
    );
    expect(result).toBe(status === "cancelled" ? "undone" : "complete");
    request.resolve({ status: "unavailable" });
    await attempt;
    expect(notifications.toastError).not.toHaveBeenCalled();
    expect(restoreComposer).toHaveBeenCalledTimes(
      status === "cancelled" ? 1 : 0,
    );
  });

  it.each([
    "cancelled",
    "too_late",
    "unavailable",
    "not_found",
  ] as const)("warns during uncertain delivery and resolves draft cleanup when undo returns %s", async (cancelStatus) => {
    const { client, handle } = createClient();
    const request = Promise.withResolvers<{ status: typeof cancelStatus }>();
    client.cancelOperation.mockReturnValueOnce(request.promise);
    notifications.toastError.mockReturnValueOnce("warning");
    const restoreComposer = vi.fn();
    const { finish } = beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });
    const attempt = undoPendingSend();
    handle.set("uncertain");
    const result = finish({ status: "uncertain", ownsNotification: true });
    expect(notifications.toastError).toHaveBeenCalledWith({
      description: "This reply may have been sent. Check Sent before retrying.",
    });
    expect(restoreComposer).not.toHaveBeenCalled();
    request.resolve({ status: cancelStatus });
    const cancelled = cancelStatus === "cancelled";
    expect(await attempt).toBe(cancelled);
    expect(await result).toBe(cancelled ? "undone" : "complete");
    expect(restoreComposer).toHaveBeenCalledTimes(cancelled ? 1 : 0);
    expect(notifications.toastError).toHaveBeenCalledOnce();
    expect(
      notifications.dismiss.mock.calls.some(([id]) => id === "warning"),
    ).toBe(cancelled);
  });

  it.each([
    "uncertain",
    "pending",
  ] as const)("cleans up %s delivery but restores a later confirmed undo", async (status) => {
    vi.useFakeTimers();
    try {
      const { client } = createClient();
      const request = Promise.withResolvers<{ status: "cancelled" }>();
      client.cancelOperation.mockReturnValueOnce(request.promise);
      const restoreComposer = vi.fn();
      const { finish } = beginUndoSend({
        i18n,
        client,
        operationId: "mutation",
        emailAccountId: "account",
        holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
        restoreComposer,
      });
      notifications.toastError.mockReturnValueOnce("warning");
      const attempt = undoPendingSend();
      const cleanup = vi.fn();
      if (status === "pending") await vi.advanceTimersByTimeAsync(31_000);
      const result = finish(
        status === "uncertain"
          ? { status, ownsNotification: true }
          : { status },
      );
      Promise.resolve(result).then(cleanup);
      await vi.advanceTimersByTimeAsync(UNDO_SEND_DELAY_MS);
      if (status === "uncertain") expect(cleanup).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(cleanup).toHaveBeenCalledWith("complete");
      expect(await attempt).toBe(false);
      request.resolve({ status: "cancelled" });
      await vi.advanceTimersByTimeAsync(0);
      expect(restoreComposer).toHaveBeenCalledOnce();
      expect(notifications.toastSuccess).toHaveBeenCalledWith({
        description: "Send cancelled",
      });
      expect(notifications.dismiss).toHaveBeenCalledWith("warning");
      expect(notifications.toastError).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "observer",
    "settlement",
  ])("restores a confirmed undo after a failed %s", async (order) => {
    const { client, handle } = createClient();
    const restoreComposer = vi.fn();
    const { finish } = beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });
    const attempt = undoPendingSend();
    if (order === "observer") handle.set("failed");
    const result = finish({ status: "failed" });
    expect(await attempt).toBe(true);
    expect(await result).toBe("undone");
    expect(restoreComposer).toHaveBeenCalledOnce();
    expect(notifications.toastError).not.toHaveBeenCalled();
  });

  it("resumes pending draft cleanup when cancellation fails", async () => {
    const { client } = createClient({ cancelStatus: "too_late" });
    const { finish } = beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer: vi.fn(),
    });
    const attempt = undoPendingSend();
    expect(await finish({ status: "pending" })).toBe("complete");
    expect(await attempt).toBe(false);
  });

  it("reports uncertainty once when undo fails before the delivery callback", async () => {
    const { client, handle } = createClient({ cancelStatus: "too_late" });
    const { finish } = beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer: vi.fn(),
    });
    const attempt = undoPendingSend();
    handle.set("uncertain");
    expect(await attempt).toBe(false);
    expect(await finish({ status: "uncertain", ownsNotification: true })).toBe(
      "complete",
    );
    expect(notifications.toastError).toHaveBeenCalledOnce();
    expect(notifications.toastError).toHaveBeenCalledWith({
      description: "This reply may have been sent. Check Sent before retrying.",
    });
  });

  it("preserves a confirmed undo when the watcher times out afterward", async () => {
    const { client } = createClient();
    const { finish } = beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer: vi.fn(),
    });
    expect(await undoPendingSend()).toBe(true);
    expect(finish({ status: "pending" })).toBe("undone");
    expect(notifications.toastError).not.toHaveBeenCalled();
  });

  it("releases the offer at expiry even if cancellation hangs", async () => {
    vi.useFakeTimers();
    try {
      const { client, handle } = createClient();
      let resolve!: (value: { status: "unavailable" }) => void;
      client.cancelOperation.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      beginUndoSend({
        i18n,
        client,
        operationId: "mutation",
        emailAccountId: "account",
        holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
        restoreComposer: vi.fn(),
      });
      const attempt = undoPendingSend();
      vi.advanceTimersByTime(UNDO_SEND_DELAY_MS);
      expect(handle.close).toHaveBeenCalledOnce();
      expect(await undoPendingSend()).toBe(false);
      expect(notifications.toastSuccess).not.toHaveBeenCalled();
      resolve({ status: "unavailable" });
      expect(await attempt).toBe(false);
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "expiry",
    "delayed timer",
    "watcher timeout",
    "sync",
    "settlement",
  ])("does not revive undo after %s during cancellation", async (event) => {
    vi.useFakeTimers();
    try {
      const { client, handle } = createClient({ cancelStatus: "unavailable" });
      const { finish } = beginUndoSend({
        i18n,
        client,
        operationId: "mutation",
        emailAccountId: "account",
        holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
        restoreComposer: vi.fn(),
      });
      const attempt = undoPendingSend();
      if (event === "expiry") vi.advanceTimersByTime(UNDO_SEND_DELAY_MS);
      if (event === "delayed timer")
        vi.setSystemTime(Date.now() + UNDO_SEND_DELAY_MS);
      if (event === "watcher timeout") {
        vi.advanceTimersByTime(UNDO_SEND_DELAY_MS);
        finish({ status: "pending" });
      }
      if (event === "sync") handle.set("succeeded");
      if (event === "settlement") finish({ status: "sent", onView: null });
      expect(await attempt).toBe(false);
      if (event !== "sync" && event !== "settlement") {
        expect(notifications.toastError).toHaveBeenCalledWith({
          title: "Couldn't undo send",
          description: "Check Sent",
        });
      } else {
        expect(notifications.toastError).not.toHaveBeenCalled();
      }
      expect(handle.close).toHaveBeenCalledOnce();
      expect(await undoPendingSend()).toBe(false);
      expect(client.cancelOperation).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows retry after a rejected cancellation request", async () => {
    const { client } = createClient();
    client.cancelOperation.mockRejectedValueOnce(new Error("offline"));
    const restoreComposer = vi.fn();
    beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });
    expect(await undoPendingSend()).toBe(false);
    expect(await undoPendingSend()).toBe(true);
    expect(restoreComposer).toHaveBeenCalledOnce();
  });

  it("lets the user retry undo when the server can't be reached", async () => {
    const restoreComposer = vi.fn();
    const { client } = createClient({ cancelStatus: "unavailable" });
    beginUndoSend({
      i18n,
      client,
      operationId: "mutation",
      emailAccountId: "account",
      holdUntil: Date.now() + UNDO_SEND_DELAY_MS,
      restoreComposer,
    });

    await expect(undoPendingSend()).resolves.toBe(false);
    expect(notifications.dismiss).not.toHaveBeenCalled();
    expect(restoreComposer).not.toHaveBeenCalled();

    client.cancelOperation.mockResolvedValue({ status: "cancelled" });
    await expect(undoPendingSend()).resolves.toBe(true);
    expect(restoreComposer).toHaveBeenCalledOnce();
  });
});

function beginExpiredSend() {
  return beginUndoSend({
    i18n,
    client: createClient().client,
    operationId: "mutation",
    emailAccountId: "account",
    holdUntil: 0,
    restoreComposer: vi.fn(),
  });
}

function expectSentToastWithoutUndo() {
  expect(notifications.dismiss).not.toHaveBeenCalled();
  expect(notifications.toastSuccess).toHaveBeenCalledWith({
    id: "undo-send:mutation",
    description: "Email sent!",
    duration: Number.POSITIVE_INFINITY,
  });
}

function createClient(options?: {
  cancelStatus?: "cancelled" | "too_late" | "unavailable" | "not_found";
}) {
  const handle = createHandle();
  const client = {
    cancelOperation: vi
      .fn()
      .mockResolvedValue({ status: options?.cancelStatus ?? "cancelled" }),
    observeOperation: vi.fn(() => handle),
  };
  return { client, handle };
}

function createHandle() {
  let listener: (() => void) | undefined;
  let data: OperationState | null = operationState("queued");
  const handle: QueryHandle<OperationState> & {
    set: (status: OperationState["status"]) => void;
  } = {
    getSnapshot: () => ({
      status: data ? "ready" : "loading",
      revision: null,
      data,
      refreshing: false,
      error: null,
    }),
    subscribe: vi.fn((next: () => void) => {
      listener = next;
      return vi.fn();
    }),
    close: vi.fn(),
    set(status) {
      data = operationState(status);
      listener?.();
    },
  };
  return handle;
}

function operationState(status: OperationState["status"]): OperationState {
  return {
    key: { accountId: "account", operationId: "mutation" },
    status,
    authority: "backend",
    attempts: 0,
    nextAttemptAtMs: null,
    error: null,
  };
}
