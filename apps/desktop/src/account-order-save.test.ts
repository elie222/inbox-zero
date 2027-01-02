import { afterEach, expect, it, vi } from "vitest";
import { observeAccountOrderSaves } from "./account-order-save";

afterEach(() => {
  vi.useRealTimers();
});

const action = {
  id: 1,
  webContentsId: 2,
  method: "POST",
  requestHeaders: { "Next-Action": "reorder" },
};

it("does not turn a release into a refresh without a matching server action", async () => {
  vi.useFakeTimers();
  const refresh = vi.fn().mockResolvedValue(true);
  const observer = observeAccountOrderSaves(refresh);
  const waiting = observer.expectSave(2);
  observer.sent({ ...action, method: "GET" });
  observer.sent({ ...action, webContentsId: 3 });
  observer.sent({ ...action, requestHeaders: {} });
  observer.finished(action);
  await vi.advanceTimersByTimeAsync(5000);
  await expect(waiting).resolves.toBe(false);
  observer.sent(action);
  observer.finished(action);
  expect(refresh).not.toHaveBeenCalled();
});

it("checks a stalled action once and again on late settlement, not for unrelated requests", async () => {
  vi.useFakeTimers();
  const refresh = vi.fn().mockResolvedValue(true);
  const observer = observeAccountOrderSaves(refresh);
  const waiting = observer.expectSave(2);
  observer.sent(action);
  observer.sent({ ...action, id: 2 });
  observer.finished({ id: 2 });
  expect(refresh).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(65_000);
  expect(refresh).toHaveBeenCalledOnce();
  observer.finished(action);
  observer.finished(action);
  await expect(waiting).resolves.toBe(true);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("cancels the watchdog on a quick response", async () => {
  vi.useFakeTimers();
  const refresh = vi.fn().mockResolvedValue(true);
  const observer = observeAccountOrderSaves(refresh);
  const waiting = observer.expectSave(2);
  observer.sent(action);
  observer.finished(action);
  await vi.advanceTimersByTimeAsync(60_000);
  await expect(waiting).resolves.toBe(true);
  expect(refresh).toHaveBeenCalledOnce();
});
