import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccountOrderRefresh } from "./account-order";

describe("desktop account order", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("limits sequential requests and keeps one trailing refresh", async () => {
    const fetchAccounts = vi.fn(async () =>
      Response.json({ emailAccounts: [{ id: "a" }] }),
    );
    const refresh = createAccountOrderRefresh(fetchAccounts, vi.fn());
    await refresh();
    const next = refresh();
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchAccounts).toHaveBeenCalledOnce();
    const trailing = refresh();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([next, trailing]);
    expect(fetchAccounts).toHaveBeenCalledTimes(2);
  });

  it("reads again after a concurrent save and sends only the latest IDs", async () => {
    let complete!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    const fetchAccounts = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(
        Response.json({
          emailAccounts: [{ id: "b", name: "Work" }, { id: "a" }],
        }),
      );
    const publish = vi.fn();
    const refresh = createAccountOrderRefresh(fetchAccounts, publish);
    const before = refresh();
    await Promise.resolve();
    const after = refresh();
    const last = refresh();
    expect(fetchAccounts).toHaveBeenCalledOnce();
    complete(Response.json({ emailAccounts: [{ id: "a" }, { id: "b" }] }));
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([before, after, last]);
    expect(fetchAccounts).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      ids: ["b", "a"],
      readId: 2,
      retryLocally: false,
    });
  });

  it("lets a save during the retry wait take the next read", async () => {
    const fetchAccounts = vi
      .fn()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(Response.json({ emailAccounts: [{ id: "b" }] }));
    const publish = vi.fn();
    const onStart = vi.fn();
    const refresh = createAccountOrderRefresh(fetchAccounts, publish, onStart);
    const first = refresh();
    await vi.advanceTimersByTimeAsync(999);
    const next = refresh();
    expect(refresh()).toBe(next);
    expect(fetchAccounts).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      ids: ["b"],
      readId: 2,
      retryLocally: false,
    });
    await Promise.all([first, next]);
    expect(onStart.mock.calls).toEqual([[1], [2]]);
  });

  it("retains a skipped success as a fallback when the trailing read and retry fail", async () => {
    let complete!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    const fetchAccounts = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const publish = vi.fn();
    const onStart = vi.fn();
    const refresh = createAccountOrderRefresh(fetchAccounts, publish, onStart);
    const before = refresh();
    await vi.advanceTimersByTimeAsync(100);
    vi.setSystemTime(0);
    const after = refresh();
    complete(Response.json({ emailAccounts: [{ id: "a" }] }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([before, after]);
    expect(fetchAccounts).toHaveBeenCalledTimes(3);
    expect(onStart.mock.calls).toEqual([[1], [2], [3]]);
    for (const [index, start] of onStart.mock.invocationCallOrder.entries()) {
      expect(start).toBeLessThan(fetchAccounts.mock.invocationCallOrder[index]);
    }
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      ids: ["a"],
      readId: 1,
      retryLocally: true,
    });
  });

  it("requests fresh local reads when neither host attempt is valid and releases the queue", async () => {
    const fetchAccounts = vi
      .fn()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(
        Response.json({ emailAccounts: [{ id: "a" }, { id: 7 }] }),
      )
      .mockResolvedValueOnce(
        Response.json({ emailAccounts: [{ id: "a" }, { id: "b" }] }),
      );
    const publish = vi.fn();
    const refresh = createAccountOrderRefresh(fetchAccounts, publish);
    const failed = refresh();
    await vi.advanceTimersByTimeAsync(1000);
    await failed;
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      ids: null,
      retryLocally: true,
    });
    const next = refresh();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(next).resolves.toBe(true);
    expect(publish).toHaveBeenLastCalledWith({
      ids: ["a", "b"],
      readId: 3,
      retryLocally: false,
    });
  });
});
