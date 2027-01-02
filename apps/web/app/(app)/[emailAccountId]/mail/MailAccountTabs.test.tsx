/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  act,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAccountOrderSync, useMailAccounts } from "./use-account-reorder";
import { MailAccountTabs } from "./MailAccountTabs";

(globalThis as { React?: typeof React }).React = React;

const { reorder, mutate, refresh } = vi.hoisted(() => ({
  refresh: vi.fn().mockResolvedValue(true),
  reorder: vi.fn().mockResolvedValue({}),
  mutate: vi.fn(),
}));

vi.mock("@/utils/actions/all-accounts", () => ({
  reorderEmailAccountsAction: reorder,
}));

vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({ data: { emailAccounts: accounts }, mutate }),
}));

const accounts = [
  { id: "first", email: "first@example.com", image: null },
  { id: "second", email: "second@example.com", image: null },
] as unknown as Parameters<typeof MailAccountTabs>[0]["accounts"];

// jsdom does not lay out, so it has no scrolling to stub over.
Element.prototype.scrollIntoView = vi.fn();

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("MailAccountTabs", () => {
  it("applies each queued confirmation in order", () => {
    const { receive } = mockDesktopOrder();
    renderTabs();
    let snapshot = { emailAccounts: accounts };
    for (const expected of [[accounts[1], accounts[0]], accounts]) {
      receive(expected.map(({ id }) => id));
      const [update, options] = mutate.mock.calls.at(-1) ?? [];
      expect(options).toEqual({ revalidate: false });
      snapshot = update(snapshot);
      expect(snapshot.emailAccounts).toEqual(expected);
    }
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();
    expect(reorder).not.toHaveBeenCalled();
  });

  it.each([
    "delayed",
    "lost",
  ])("observes one save with a %s response", async (outcome) => {
    mockDesktopOrder();
    const save = Promise.withResolvers<object>();
    reorder.mockReturnValueOnce(save.promise);
    const { second } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    fireEvent.pointerUp(window);
    expect(refresh).toHaveBeenCalledOnce();
    if (outcome === "lost") save.reject(new Error("Lost response"));
    else save.resolve({});
    await waitFor(() => expect(refresh).toHaveBeenCalledExactlyOnceWith());
    if (outcome === "lost")
      await waitFor(() => expect(mutate).toHaveBeenLastCalledWith());
  });

  it("reloads membership after a rejection even if the host successfully reads a smaller set", async () => {
    const { receive } = mockDesktopOrder();
    reorder.mockResolvedValueOnce({ serverError: "Account removed" });
    refresh.mockImplementationOnce(async () => {
      receive(["first"]);
      return true;
    });
    const { second } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    fireEvent.pointerUp(window);
    await waitFor(() => expect(mutate).toHaveBeenLastCalledWith());
    expect(reorder).toHaveBeenCalledOnce();
  });

  it("does not restore a failed preview after two overlapping failures", async () => {
    mockDesktopOrder();
    const first = Promise.withResolvers<object>();
    const next = Promise.withResolvers<object>();
    reorder
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(next.promise);
    const { second } = renderTabs();
    const { result } = renderHook(useMailAccounts);
    for (const pointerId of [1, 2]) {
      fireEvent.pointerDown(second, { pointerId, button: 0, clientX: 200 });
      fireEvent.pointerMove(window, { pointerId, clientX: 65 });
      fireEvent.pointerUp(window, { pointerId });
    }
    expect(reorder).toHaveBeenCalledTimes(2);
    await act(async () => first.reject(new Error("Offline")));
    expect(result.current.data?.emailAccounts[0].id).toBe("second");
    await act(async () => next.reject(new Error("Offline")));
    expect(result.current.data?.emailAccounts).toEqual(accounts);
    expect(mutate.mock.calls.every((args) => args.length === 0)).toBe(true);
  });

  it("does not undo a watchdog confirmation when the response is lost", async () => {
    vi.useFakeTimers();
    const { receive } = mockDesktopOrder();
    const save = Promise.withResolvers<object>();
    reorder.mockReturnValueOnce(save.promise);
    const { second } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    fireEvent.pointerUp(window);
    await act(async () => vi.advanceTimersByTimeAsync(10_000).then(() => {}));
    receive(["second", "first"]);
    await act(async () => save.reject(new Error("Lost")));
    const updates = mutate.mock.calls.filter((args) => args.length);
    expect(updates).toHaveLength(1);
    expect(updates[0][0]({ emailAccounts: accounts }).emailAccounts).toEqual([
      accounts[1],
      accounts[0],
    ]);
  });

  it("shares the live drag with shortcuts and restores them on cancellation", () => {
    mockDesktopOrder();
    const { second } = renderTabs();
    const { result } = renderHook(useMailAccounts);
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    expect(result.current.data?.emailAccounts[0].id).toBe("second");
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.pointerUp(window);
    expect(result.current.data?.emailAccounts).toEqual(accounts);
    expect(mutate).not.toHaveBeenCalled();
    expect(reorder).not.toHaveBeenCalled();
  });

  it("cancels a press on Escape before crossing the drag threshold", () => {
    mockDesktopOrder();
    const { second } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.pointerMove(window, { clientX: 65 });
    fireEvent.pointerUp(window);
    expect(reorder).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("keeps a newer drop until a read started after it can confirm the order", async () => {
    const { start, receive } = mockDesktopOrder();
    const save = Promise.withResolvers<object>();
    reorder.mockReturnValueOnce(save.promise);
    const { second } = renderTabs();
    const { result } = renderHook(useMailAccounts);
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    fireEvent.pointerUp(window);
    act(() => receive(["first", "second"], 1));
    expect(result.current.data?.emailAccounts[0].id).toBe("second");
    act(() => start(2));
    act(() => receive(["first", "second"], 2));
    expect(result.current.data?.emailAccounts).toEqual(accounts);
    await act(async () => save.resolve({}));
  });

  it("keeps the drag active when a different pointer is released", () => {
    mockDesktopOrder();
    const { second } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 65, pointerId: 1 });
    fireEvent.pointerUp(window, { pointerId: 2 });
    expect(reorder).not.toHaveBeenCalled();
    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(reorder).toHaveBeenCalledOnce();
  });

  it("refreshes membership with no visible tab strip", () => {
    const { receive } = mockDesktopOrder();
    renderHook(useAccountOrderSync);
    receive(["first", "second", "new"]);
    expect(mutate).toHaveBeenCalledExactlyOnceWith();
  });

  it("revalidates membership instead of applying an unrelated or incomplete order", () => {
    const { receive } = mockDesktopOrder();
    renderTabs();
    for (const ids of [
      null,
      ["second"],
      ["first", "first"],
      ["second", "unknown"],
    ]) {
      receive(ids);
      expect(mutate).toHaveBeenCalledExactlyOnceWith();
      mutate.mockClear();
    }
  });

  it("revalidates instead of applying an order read before this window loaded", () => {
    const { receive } = mockDesktopOrder();
    renderTabs();
    receive(["second", "first"], 0);
    expect(mutate).toHaveBeenCalledExactlyOnceWith();
  });

  it("uses a fallback only until a fresh read can confirm the last save", () => {
    const { receive } = mockDesktopOrder();
    renderTabs();
    receive(["second", "first"], 1, true);
    expect(
      mutate.mock.calls[0][0]({ emailAccounts: accounts }).emailAccounts,
    ).toEqual([accounts[1], accounts[0]]);
    expect(mutate).toHaveBeenLastCalledWith();
  });

  it("revalidates locally if the desktop refresh fails", async () => {
    mockDesktopOrder();
    refresh.mockResolvedValueOnce(false);
    const { second } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    fireEvent.pointerUp(window);
    await waitFor(() => expect(mutate).toHaveBeenLastCalledWith());
  });

  it("scrolls to the active account in the preview order", () => {
    const { second, rerender, onSelect } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    rerender(
      <MailAccountTabs
        accounts={accounts}
        activeAccountId="second"
        onSelectAccount={onSelect}
        onSelectAll={onSelect}
      />,
    );
    const target = vi
      .mocked(Element.prototype.scrollIntoView)
      .mock.contexts.at(-1);
    expect(target).toBe(second.closest("[data-account-id]"));
  });

  it("suppresses only the release click when membership changes mid-drag", async () => {
    vi.useFakeTimers();
    const { second, rerender, onSelect } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    rerender(
      <MailAccountTabs
        accounts={[...accounts, { ...accounts[0], id: "new", email: "third" }]}
        activeAccountId="first"
        onSelectAccount={onSelect}
        onSelectAll={onSelect}
      />,
    );
    fireEvent.pointerUp(window);
    fireEvent.click(second);
    expect(reorder).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.body.style.cursor).toBe("");
    await vi.advanceTimersByTimeAsync(0);
    fireEvent.click(second);
    expect(onSelect).toHaveBeenCalledWith("second");
  });

  it("previews and saves the new order without activating a different inbox", () => {
    const { second, onSelect } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    expect(screen.getAllByRole("button").map((tab) => tab.title)).toEqual([
      "All accounts",
      accounts[1].email,
      accounts[0].email,
    ]);
    expect(reorder).not.toHaveBeenCalled();
    fireEvent.pointerUp(window, { button: 0, clientX: 65 });
    fireEvent.click(second);
    expect(reorder).toHaveBeenCalledWith({
      emailAccountIds: ["second", "first"],
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("cancels a drag on Escape, and keeps All fixed", () => {
    const { second, onSelect } = renderTabs();
    const all = screen.getByRole("button", { name: "All accounts" });
    fireEvent.pointerDown(all, { button: 0, clientX: 10 });
    fireEvent.pointerMove(window, { clientX: 210 });
    fireEvent.pointerUp(window);
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 50 });
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.pointerUp(window);
    expect(screen.getAllByRole("button")[2]).toBe(second);
    expect(reorder).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows a picked tab as selected while its inbox is still loading", () => {
    const onSelectAccount = vi.fn();
    render(
      <MailAccountTabs
        accounts={accounts}
        activeAccountId="first"
        pendingAccountId="second"
        onSelectAccount={onSelectAccount}
        onSelectAll={vi.fn()}
      />,
    );

    const first = screen.getByRole("button", { name: "first@example.com" });
    const second = screen.getByRole("button", { name: "second@example.com" });
    // Assistive tech still hears the inbox on screen until the switch lands.
    expect(first.getAttribute("aria-current")).toBe("page");
    expect(second.getAttribute("aria-current")).toBeNull();
    expect(second.className).toContain("bg-background");
    expect(first.className).not.toContain("bg-background");

    fireEvent.click(second);
    expect(onSelectAccount).not.toHaveBeenCalled();
    // Picking the open inbox again takes the pending click back.
    fireEvent.click(first);
    expect(onSelectAccount).toHaveBeenCalledWith("first");
  });

  it("shows All as selected while the combined inbox loads", () => {
    render(
      <MailAccountTabs
        accounts={accounts}
        activeAccountId="first"
        pendingAccountId={null}
        onSelectAccount={vi.fn()}
        onSelectAll={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "All accounts" }).className,
    ).toContain("bg-background");
  });
});

function renderTabs() {
  renderHook(useAccountOrderSync);
  const onSelect = vi.fn();
  const { rerender } = render(
    <MailAccountTabs
      accounts={accounts}
      activeAccountId="first"
      onSelectAccount={onSelect}
      onSelectAll={onSelect}
    />,
  );
  const items = document.querySelectorAll("[data-account-id]");
  items.forEach((item, index) => {
    Object.defineProperties(item, {
      offsetLeft: { value: 50 + 110 * index },
      offsetWidth: { value: 110 },
    });
  });
  return {
    rerender,
    second: screen.getByRole("button", { name: accounts[1].email }),
    onSelect,
  };
}

function mockDesktopOrder() {
  let receive!: (ids: unknown) => void;
  let start!: (id: number) => void;
  vi.stubGlobal("inboxZeroDesktop", {
    beginAccountReorder: refresh,
    onAccountOrderRead(listener: (id: number) => void) {
      start = listener;
      listener(1);
      return vi.fn();
    },
    onAccountOrder(listener: (ids: unknown) => void) {
      receive = listener;
      return vi.fn();
    },
  });
  return {
    start: (id: number) => start(id),
    receive: (ids: string[] | null, readId = 1, retryLocally = false) =>
      receive({ ids, readId, retryLocally }),
  };
}
