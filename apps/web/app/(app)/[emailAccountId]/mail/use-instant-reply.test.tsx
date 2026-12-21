// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePremium } from "@/hooks/usePremium";
import { useInstantReply } from "./use-instant-reply";

vi.mock("@/hooks/usePremium", () => ({ usePremium: vi.fn() }));

function withAiAccess(hasAiAccess: boolean) {
  vi.mocked(usePremium).mockReturnValue({
    hasAiAccess,
  } as ReturnType<typeof usePremium>);
}

describe("useInstantReply", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    withAiAccess(true);
  });

  it("asks for suggestions only once the setting is known to be on", () => {
    const updatePreferences = vi.fn();
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean | undefined }) =>
        useInstantReply({ enabled, updatePreferences }),
      { initialProps: { enabled: undefined as boolean | undefined } },
    );

    expect(result.current.instantReply).toBe(false);
    expect(result.current.toggleInstantReply).toBeUndefined();

    rerender({ enabled: true });
    expect(result.current.instantReply).toBe(true);
    act(() => result.current.toggleInstantReply?.());
    expect(updatePreferences).toHaveBeenCalledWith({ instantReply: false });
  });

  it("never asks without AI access, while still showing the setting", () => {
    withAiAccess(false);
    const { result } = renderHook(() =>
      useInstantReply({ enabled: true, updatePreferences: vi.fn() }),
    );

    expect(result.current.instantReply).toBe(false);
    expect(result.current.instantReplySetting).toBe(true);
  });
});
