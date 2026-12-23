// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useComposeAction } from "./useComposeAction";

it.each([
  "send",
  "discard",
  "popOut",
] as const)("blocks competing actions during %s and releases the composer on failure", async (action) => {
  const { result } = renderHook(useComposeAction);
  const perform = vi.fn().mockResolvedValue(undefined);
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((_, reject) => {
    fail = reject;
  });
  await act(async () => {
    const first = result.current.run(action, () => pending);
    await result.current.run("send", perform);
    await result.current.run("discard", perform);
    await result.current.run("popOut", perform);
    expect(perform).not.toHaveBeenCalled();
    fail(new Error("offline"));
    await expect(first).rejects.toThrow("offline");
  });
  await act(() => result.current.run("send", perform));
  expect(perform).toHaveBeenCalledOnce();
});
