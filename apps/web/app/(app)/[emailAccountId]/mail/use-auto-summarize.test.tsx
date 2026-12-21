// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toastSuccess } from "@/components/Toast";
import { usePremium } from "@/hooks/usePremium";
import { useAutoSummarize } from "./use-auto-summarize";

vi.mock("@/hooks/usePremium", () => ({ usePremium: vi.fn() }));
vi.mock("@/components/Toast", () => ({ toastSuccess: vi.fn() }));

function withAiAccess(hasAiAccess: boolean) {
  vi.mocked(usePremium).mockReturnValue({
    hasAiAccess,
  } as ReturnType<typeof usePremium>);
}

describe("useAutoSummarize", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    withAiAccess(true);
  });

  it("turns Auto Summarize off and says so", () => {
    const updatePreferences = vi.fn();
    const { result } = renderHook(() =>
      useAutoSummarize({ enabled: true, updatePreferences }),
    );

    expect(result.current.autoSummarize).toBe(true);
    act(() => result.current.toggleAutoSummarize?.());

    expect(updatePreferences).toHaveBeenCalledWith({ autoSummarize: false });
    expect(toastSuccess).toHaveBeenCalledWith({
      description: "Auto Summarize off",
    });
  });

  it("turns Auto Summarize back on", () => {
    const updatePreferences = vi.fn();
    const { result } = renderHook(() =>
      useAutoSummarize({ enabled: false, updatePreferences }),
    );

    expect(result.current.autoSummarize).toBe(false);
    act(() => result.current.toggleAutoSummarize?.());

    expect(updatePreferences).toHaveBeenCalledWith({ autoSummarize: true });
    expect(toastSuccess).toHaveBeenCalledWith({
      description: "Auto Summarize on",
    });
  });

  it("summarizes nothing until the settings have loaded", () => {
    const { result } = renderHook(() =>
      useAutoSummarize({ enabled: undefined, updatePreferences: vi.fn() }),
    );

    expect(result.current.autoSummarize).toBe(false);
    expect(result.current.toggleAutoSummarize).toBeUndefined();
  });

  it("offers no toggle and no summary line without AI access", () => {
    withAiAccess(false);
    const updatePreferences = vi.fn();
    const { result } = renderHook(() =>
      useAutoSummarize({ enabled: true, updatePreferences }),
    );

    expect(result.current.autoSummarize).toBe(false);
    expect(result.current.toggleAutoSummarize).toBeUndefined();
  });
});
