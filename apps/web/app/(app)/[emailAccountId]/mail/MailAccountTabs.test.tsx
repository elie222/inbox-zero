/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MailAccountTabs } from "./MailAccountTabs";

(globalThis as { React?: typeof React }).React = React;

const { reorder, mutate, fetchAccounts } = vi.hoisted(() => ({
  fetchAccounts: vi.fn(),
  reorder: vi.fn().mockResolvedValue({}),
  mutate: vi.fn(),
}));

vi.mock("@/utils/actions/all-accounts", () => ({
  reorderEmailAccountsAction: reorder,
}));
vi.mock("@/providers/swr-fetcher", () => ({ swrFetcher: fetchAccounts }));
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
  vi.unstubAllGlobals();
});

describe("MailAccountTabs", () => {
  it("only applies permutations of this account set and never fetches on a message", () => {
    const { receive } = mockOrderChannel();
    renderTabs();
    for (const data of [
      "saved",
      { type: "order-changed", source: "peer" },
      ["second"],
      ["first", "first"],
      ["second", "unknown"],
      ["first", "second"],
    ])
      receive(data);
    expect(mutate).not.toHaveBeenCalled();
    receive(["second", "first"]);
    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      { emailAccounts: [accounts[1], accounts[0]] },
      { revalidate: false },
    );
    expect(fetchAccounts).not.toHaveBeenCalled();
    expect(reorder).not.toHaveBeenCalled();
  });

  it.each([
    "delayed",
    "lost",
  ])("shares only the server order after a %s save response", async (outcome) => {
    const { postMessage } = mockOrderChannel();
    const save = Promise.withResolvers<object>();
    reorder.mockReturnValueOnce(save.promise);
    // A different window has already committed the original order again.
    fetchAccounts.mockResolvedValueOnce({ emailAccounts: accounts });
    const { second } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    fireEvent.pointerUp(window);
    expect(postMessage).not.toHaveBeenCalled();
    if (outcome === "lost") save.reject(new Error("Lost response"));
    else save.resolve({});
    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(["first", "second"]),
    );
    expect(fetchAccounts).toHaveBeenCalledOnce();
    expect(mutate).toHaveBeenLastCalledWith(
      { emailAccounts: accounts },
      { revalidate: false },
    );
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

  it("abandons a drag when account membership changes", () => {
    const { second, rerender, onSelect } = renderTabs();
    fireEvent.pointerDown(second, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 65 });
    rerender(
      <MailAccountTabs
        accounts={[accounts[0]]}
        activeAccountId="first"
        onSelectAccount={onSelect}
        onSelectAll={onSelect}
      />,
    );
    fireEvent.pointerUp(window);
    expect(reorder).not.toHaveBeenCalled();
    expect(document.body.style.cursor).toBe("");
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

function mockOrderChannel() {
  vi.stubGlobal("navigator", {
    locks: {
      request: (_: string, callback: () => Promise<void>) => callback(),
    },
  });
  let listener!: (message: MessageEvent) => void;
  const postMessage = vi.fn();
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      set onmessage(handler: (message: MessageEvent) => void) {
        listener = handler;
      }
      postMessage = postMessage;
      close = vi.fn();
    },
  );
  return {
    receive: (data: unknown) => listener(new MessageEvent("message", { data })),
    postMessage,
  };
}
