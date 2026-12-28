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
    expect(publish).toHaveBeenCalledExactlyOnceWith(["b", "a"]);
  });

  it("publishes nothing on failed or malformed reads and releases the queue", async () => {
    const fetchAccounts = vi
      .fn()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(
        Response.json({ emailAccounts: [{ id: "a" }, { id: 7 }] }),
      )
      .mockResolvedValueOnce(
        Response.json({ emailAccounts: [{ id: "a" }, { id: "b" }] }),
      );
    const publish = vi.fn();
    const refresh = createAccountOrderRefresh(fetchAccounts, publish);
    for (let i = 0; i < 3; i++) {
      await expect(refresh()).resolves.toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(publish).not.toHaveBeenCalled();
    await expect(refresh()).resolves.toBe(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith(["a", "b"]);
  });
});
