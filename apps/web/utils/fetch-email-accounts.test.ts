import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchEmailAccounts,
  resetEmailAccountsInflight,
  subscribeEmailAccounts,
} from "./fetch-email-accounts";

const { swrFetcher } = vi.hoisted(() => ({
  swrFetcher: vi.fn(),
}));

vi.mock("@/providers/swr-fetcher", () => ({
  swrFetcher,
}));

describe("fetchEmailAccounts", () => {
  beforeEach(() => {
    resetEmailAccountsInflight();
    swrFetcher.mockReset();
  });

  afterEach(() => {
    resetEmailAccountsInflight();
  });

  it("reuses one in-flight request for concurrent callers", async () => {
    let resolveRequest: (value: { emailAccounts: unknown[] }) => void =
      () => {};
    swrFetcher.mockReturnValue(
      new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    );

    const first = fetchEmailAccounts();
    const second = fetchEmailAccounts();

    expect(swrFetcher).toHaveBeenCalledTimes(1);

    resolveRequest({ emailAccounts: [] });
    await expect(first).resolves.toEqual({ emailAccounts: [] });
    await expect(second).resolves.toEqual({ emailAccounts: [] });
  });

  it.each([
    "resolves",
    "rejects",
  ])("keeps the new read active when the pre-save request %s", async (outcome) => {
    const first = Promise.withResolvers<{ emailAccounts: unknown[] }>();
    const fresh = Promise.withResolvers<{ emailAccounts: unknown[] }>();
    swrFetcher
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(fresh.promise);
    const listener = vi.fn();
    const unsubscribe = subscribeEmailAccounts(listener);
    try {
      const before = fetchEmailAccounts();
      expect(resetEmailAccountsInflight()).toBe(true);
      const after = fetchEmailAccounts();
      if (outcome === "resolves") {
        first.resolve({ emailAccounts: [] });
        await expect(before).resolves.toEqual({ emailAccounts: [] });
      } else {
        first.reject(new Error("read failed"));
        await expect(before).rejects.toThrow("read failed");
      }
      expect(listener).not.toHaveBeenCalled();
      expect(fetchEmailAccounts()).toBe(after);
      fresh.resolve({ emailAccounts: [{ id: "b" }, { id: "a" }] });
      await after;
      expect(listener).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it("does not publish the old order after the new read completes", async () => {
    const first = Promise.withResolvers<{ emailAccounts: unknown[] }>();
    const fresh = { emailAccounts: [{ id: "b" }, { id: "a" }] };
    swrFetcher.mockReturnValueOnce(first.promise).mockResolvedValueOnce(fresh);
    const listener = vi.fn();
    const unsubscribe = subscribeEmailAccounts(listener);
    try {
      const before = fetchEmailAccounts();
      resetEmailAccountsInflight();
      await fetchEmailAccounts();
      first.resolve({ emailAccounts: [{ id: "a" }, { id: "b" }] });
      await before;
      expect(listener).toHaveBeenCalledExactlyOnceWith(fresh);
    } finally {
      unsubscribe();
    }
  });

  it("allows retry after a rejected read without notifying subscribers", async () => {
    const fresh = { emailAccounts: [{ id: "a" }] };
    swrFetcher
      .mockRejectedValueOnce(new Error("read failed"))
      .mockResolvedValueOnce(fresh);
    const listener = vi.fn();
    const unsubscribe = subscribeEmailAccounts(listener);
    try {
      await expect(fetchEmailAccounts()).rejects.toThrow("read failed");
      expect(listener).not.toHaveBeenCalled();
      await expect(fetchEmailAccounts()).resolves.toEqual(fresh);
      expect(listener).toHaveBeenCalledExactlyOnceWith(fresh);
    } finally {
      unsubscribe();
    }
  });

  it("starts a new request after the previous one settles", async () => {
    swrFetcher
      .mockResolvedValueOnce({ emailAccounts: [{ id: "a" }] })
      .mockResolvedValueOnce({ emailAccounts: [{ id: "b" }] });

    await expect(fetchEmailAccounts()).resolves.toEqual({
      emailAccounts: [{ id: "a" }],
    });
    await expect(fetchEmailAccounts()).resolves.toEqual({
      emailAccounts: [{ id: "b" }],
    });

    expect(swrFetcher).toHaveBeenCalledTimes(2);
  });

  it("notifies subscribers after a successful refresh", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeEmailAccounts(listener);
    swrFetcher
      .mockResolvedValueOnce({ emailAccounts: [{ id: "a" }] })
      .mockResolvedValueOnce({ emailAccounts: [{ id: "b" }] })
      .mockResolvedValueOnce({ emailAccounts: [{ id: "c" }] });

    await fetchEmailAccounts();
    await fetchEmailAccounts();
    unsubscribe();
    await fetchEmailAccounts();

    expect(listener).toHaveBeenNthCalledWith(1, {
      emailAccounts: [{ id: "a" }],
    });
    expect(listener).toHaveBeenNthCalledWith(2, {
      emailAccounts: [{ id: "b" }],
    });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
