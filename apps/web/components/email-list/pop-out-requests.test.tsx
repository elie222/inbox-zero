// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimComposerPopOut,
  clearComposerPopOutRequest,
  dispatchMailSearchFocus,
  getComposerPopOutRequest,
  POP_OUT_REQUEST_TTL_MS,
  popOutDraftAndSearch,
  requestComposerPopOut,
  useComposerPopOutRequest,
  useMailSearchFocusRequests,
  usePopOutOnRequest,
} from "./pop-out-requests";

afterEach(() => {
  cleanup();
  clearComposerPopOutRequest();
});

describe("composer pop-out requests", () => {
  it("names only the composer for that message and mode", () => {
    const id = requestComposerPopOut("m-1", "reply", 1000);

    expect(getComposerPopOutRequest("m-1", "reply", 1000)).toBe(id);
    expect(getComposerPopOutRequest("m-1", "forward", 1000)).toBeUndefined();
    expect(getComposerPopOutRequest("m-2", "reply", 1000)).toBeUndefined();
  });

  it("lapses when no composer opens in time", () => {
    requestComposerPopOut("m-1", "reply", 1000);

    expect(
      getComposerPopOutRequest(
        "m-1",
        "reply",
        1000 + POP_OUT_REQUEST_TTL_MS + 1,
      ),
    ).toBeUndefined();
  });

  it("lets exactly one composer claim a request", () => {
    const id = requestComposerPopOut("m-1", "reply");

    expect(claimComposerPopOut(id)).toBe(true);
    expect(claimComposerPopOut(id)).toBe(false);
    expect(getComposerPopOutRequest("m-1", "reply")).toBeUndefined();
  });

  it("replaces an older request with the newest key press", () => {
    const first = requestComposerPopOut("m-1", "reply");
    const second = requestComposerPopOut("m-1", "forward");

    expect(claimComposerPopOut(first)).toBe(false);
    expect(getComposerPopOutRequest("m-1", "forward")).toBe(second);
  });

  it("tells an already open composer about a request made after it mounted", () => {
    const { result } = renderHook(() =>
      useComposerPopOutRequest("m-1", "reply"),
    );
    expect(result.current).toBeUndefined();

    let id = 0;
    act(() => {
      id = requestComposerPopOut("m-1", "reply");
    });
    expect(result.current).toBe(id);
  });

  it("pops out once the editor is ready, and only once", () => {
    const popOut = vi.fn();
    const id = requestComposerPopOut("m-1", "reply");
    const { rerender } = renderHook(
      ({ ready }) => usePopOutOnRequest({ requestId: id, ready, popOut }),
      { initialProps: { ready: false } },
    );
    expect(popOut).not.toHaveBeenCalled();

    rerender({ ready: true });
    rerender({ ready: true });
    expect(popOut).toHaveBeenCalledTimes(1);
    expect(getComposerPopOutRequest("m-1", "reply")).toBeUndefined();
  });

  it("leaves the request for another composer when this one cannot pop out", () => {
    const id = requestComposerPopOut("m-1", "reply");
    renderHook(() =>
      usePopOutOnRequest({ requestId: id, ready: true, popOut: undefined }),
    );

    expect(getComposerPopOutRequest("m-1", "reply")).toBe(id);
  });
});

describe("composer pop-out request lifetime", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lapses within seconds, so a later composer cannot inherit it", () => {
    expect(POP_OUT_REQUEST_TTL_MS).toBeLessThanOrEqual(2000);
  });

  it("is dropped when cleared by a plain reply, forward or return", () => {
    const id = requestComposerPopOut("m-1", "reply");
    clearComposerPopOutRequest();

    expect(getComposerPopOutRequest("m-1", "reply")).toBeUndefined();
    expect(claimComposerPopOut(id)).toBe(false);
  });

  it("stays with a composer that saw it in time while its editor loads", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    requestComposerPopOut("m-1", "reply");
    const { result, rerender } = renderHook(() =>
      useComposerPopOutRequest("m-1", "reply"),
    );
    const id = result.current;
    expect(id).toBeDefined();

    vi.setSystemTime(10_000 + POP_OUT_REQUEST_TTL_MS + 5000);
    rerender();
    expect(result.current).toBe(id);
  });

  it("is not handed to a composer that mounts after it lapsed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    requestComposerPopOut("m-1", "reply");

    vi.setSystemTime(10_000 + POP_OUT_REQUEST_TTL_MS + 1);
    const { result } = renderHook(() =>
      useComposerPopOutRequest("m-1", "reply"),
    );
    expect(result.current).toBeUndefined();
  });

  it("is dropped by a composer once cleared", () => {
    requestComposerPopOut("m-1", "reply");
    const { result } = renderHook(() =>
      useComposerPopOutRequest("m-1", "reply"),
    );
    expect(result.current).toBeDefined();

    act(() => clearComposerPopOutRequest());
    expect(result.current).toBeUndefined();
  });

  // The reviewer's case: a pop-out key whose composer could not open, then a
  // plain reply. The plain path clears the request before its composer mounts.
  it("never pops out a plain reply opened after an unclaimed request", () => {
    const popOut = vi.fn();
    requestComposerPopOut("m-1", "reply");
    // The composer for m-1 cannot open (already in its window, or closed).
    clearComposerPopOutRequest(); // what a plain reply does first
    const { result } = renderHook(() => {
      const requestId = useComposerPopOutRequest("m-1", "reply");
      usePopOutOnRequest({ requestId, ready: true, popOut });
      return requestId;
    });

    expect(result.current).toBeUndefined();
    expect(popOut).not.toHaveBeenCalled();
  });
});

describe("popOutDraftAndSearch", () => {
  it("saves, pops out without focus, then focuses search", async () => {
    const calls: string[] = [];
    const flushDraft = vi.fn(async () => {
      calls.push("flush");
      return true;
    });
    const onPopOut = vi.fn((options: { focus: boolean }) => {
      calls.push(`popOut:${options.focus}`);
    });
    const focusSearch = vi.fn(() => calls.push("search"));

    await expect(
      popOutDraftAndSearch({
        isSubmitting: false,
        flushDraft,
        onPopOut,
        focusSearch,
      }),
    ).resolves.toBe(true);
    expect(calls).toEqual(["flush", "popOut:false", "search"]);
  });

  it("neither pops out nor searches when the draft fails to save", async () => {
    const onPopOut = vi.fn();
    const focusSearch = vi.fn();

    await expect(
      popOutDraftAndSearch({
        isSubmitting: false,
        flushDraft: async () => false,
        onPopOut,
        focusSearch,
      }),
    ).resolves.toBe(false);
    expect(onPopOut).not.toHaveBeenCalled();
    expect(focusSearch).not.toHaveBeenCalled();
  });

  it("only searches from the compose window, which has nowhere to pop out to", async () => {
    const flushDraft = vi.fn(async () => true);
    const focusSearch = vi.fn();

    await popOutDraftAndSearch({
      isSubmitting: false,
      flushDraft,
      onPopOut: undefined,
      focusSearch,
    });
    expect(flushDraft).not.toHaveBeenCalled();
    expect(focusSearch).toHaveBeenCalledOnce();
  });

  it("does nothing while the draft is sending", async () => {
    const flushDraft = vi.fn(async () => true);
    const onPopOut = vi.fn();
    const focusSearch = vi.fn();

    await popOutDraftAndSearch({
      isSubmitting: true,
      flushDraft,
      onPopOut,
      focusSearch,
    });
    expect(flushDraft).not.toHaveBeenCalled();
    expect(onPopOut).not.toHaveBeenCalled();
    expect(focusSearch).not.toHaveBeenCalled();
  });

  it("focuses the mail screen's search by default", async () => {
    const onFocusSearch = vi.fn();
    renderHook(() => useMailSearchFocusRequests(onFocusSearch));

    await popOutDraftAndSearch({
      isSubmitting: false,
      flushDraft: async () => true,
      onPopOut: undefined,
    });
    expect(onFocusSearch).toHaveBeenCalledOnce();
  });
});

describe("mail search focus requests", () => {
  it("reaches the mail screen's search handler", () => {
    const onFocusSearch = vi.fn();
    const { unmount } = renderHook(() =>
      useMailSearchFocusRequests(onFocusSearch),
    );

    dispatchMailSearchFocus();
    expect(onFocusSearch).toHaveBeenCalledTimes(1);

    unmount();
    dispatchMailSearchFocus();
    expect(onFocusSearch).toHaveBeenCalledTimes(1);
  });
});
