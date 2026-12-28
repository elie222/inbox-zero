import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchEmailAccounts,
  resetEmailAccountsInflight,
  revalidateEmailAccounts,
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

  it("does not reuse an account read that started before a reorder", async () => {
    const pending = Promise.withResolvers<{
      emailAccounts: { id: string }[];
    }>();
    const saved = { emailAccounts: [{ id: "b" }, { id: "a" }] };
    swrFetcher
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(saved);
    const first = fetchEmailAccounts();
    const refresh = revalidateEmailAccounts(fetchEmailAccounts);
    pending.resolve({ emailAccounts: [...saved.emailAccounts].reverse() });
    await first;
    await expect(refresh).resolves.toEqual(saved);
    expect(swrFetcher).toHaveBeenCalledTimes(2);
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
