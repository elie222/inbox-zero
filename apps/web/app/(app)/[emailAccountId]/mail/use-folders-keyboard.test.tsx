// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canShowFoldersFrom, useFoldersKeyboard } from "./use-folders-keyboard";

let wideScreen = true;

beforeEach(() => {
  wideScreen = true;
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: wideScreen })),
  );
  // jsdom lays nothing out; every element counts as visible.
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([
    {},
  ] as unknown as DOMRectList);
  Element.prototype.scrollIntoView = vi.fn();
  document.body.innerHTML = `
    <div data-mail-list><button id="row">Conversation</button></div>
    <aside data-mail-sidebar>
      <nav>
        <a href="/inbox" id="inbox" aria-current="page">Inbox</a>
        <a href="/starred" id="starred">Starred</a>
        <button id="labels">Labels</button>
      </nav>
    </aside>
    <textarea id="field"></textarea>`;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function setup({ isRailOpen = true } = {}) {
  const setOpenSidebars = vi.fn();
  const setPanelOpen = vi.fn();
  const { result } = renderHook(() =>
    useFoldersKeyboard({ isRailOpen, setOpenSidebars, setPanelOpen }),
  );
  return { showFolders: result.current, setOpenSidebars, setPanelOpen };
}

function press(key: string, target: Element | null = document.activeElement) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  target?.dispatchEvent(event);
  return event;
}

const byId = (id: string) => document.getElementById(id)!;

describe("useFoldersKeyboard", () => {
  it("moves focus to the open folder and walks the folders with the arrows and J/K", () => {
    const { showFolders } = setup();
    byId("row").focus();

    act(() => showFolders());
    expect(document.activeElement).toBe(byId("inbox"));

    const down = press("ArrowDown");
    expect(document.activeElement).toBe(byId("starred"));
    expect(down.defaultPrevented).toBe(true);
    press("j");
    expect(document.activeElement).toBe(byId("labels"));
    press("k");
    expect(document.activeElement).toBe(byId("starred"));
  });

  it("keeps folder keys from reaching the conversation list", () => {
    const { showFolders } = setup();
    const listKeys = vi.fn();
    document.addEventListener("keydown", listKeys);
    act(() => showFolders());

    press("ArrowDown");
    press("j");

    expect(listKeys).not.toHaveBeenCalled();
    document.removeEventListener("keydown", listKeys);
  });

  it.each([
    "ArrowRight",
    "Escape",
  ])("returns focus where it was with %s and collapses the rail it opened", (key) => {
    const { showFolders, setOpenSidebars } = setup({ isRailOpen: false });
    byId("row").focus();

    act(() => showFolders());
    const [open] = setOpenSidebars.mock.calls[0];
    expect(open(["chat-sidebar"])).toEqual(["chat-sidebar", "left-sidebar"]);

    press(key);

    expect(document.activeElement).toBe(byId("row"));
    const [close] = setOpenSidebars.mock.calls[1];
    expect(close(["chat-sidebar", "left-sidebar"])).toEqual(["chat-sidebar"]);
  });

  it("waits for a collapsed rail to expand before moving focus into it", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    const rail = document.createElement("div");
    rail.dataset.state = "collapsed";
    const sidebar = document.querySelector("[data-mail-sidebar]")!;
    sidebar.replaceWith(rail);
    rail.append(sidebar);
    byId("row").focus();
    const { showFolders } = setup({ isRailOpen: false });

    act(() => showFolders());
    expect(document.activeElement).toBe(byId("row"));

    rail.dataset.state = "expanded";
    frames.shift()?.(0);
    expect(document.activeElement).toBe(byId("inbox"));
  });

  it("leaves an already open rail open", () => {
    const { showFolders, setOpenSidebars } = setup({ isRailOpen: true });

    act(() => showFolders());
    press("ArrowRight");

    expect(setOpenSidebars).not.toHaveBeenCalled();
  });

  it("opens the navigation panel on a narrow screen and closes it again", () => {
    wideScreen = false;
    const { showFolders, setPanelOpen } = setup();

    act(() => showFolders());
    expect(setPanelOpen).toHaveBeenLastCalledWith(true);
    press("Escape");
    expect(setPanelOpen).toHaveBeenLastCalledWith(false);
  });

  it("hands the keyboard back once a folder is opened with Enter", () => {
    vi.useFakeTimers();
    const { showFolders, setOpenSidebars } = setup({ isRailOpen: false });
    act(() => showFolders());

    press("Enter");
    act(() => vi.runAllTimers());

    expect(setOpenSidebars).toHaveBeenCalledTimes(2);
    expect(document.activeElement).not.toBe(byId("inbox"));
    vi.useRealTimers();
  });

  it("stops handling keys once the mouse moves focus elsewhere", () => {
    const { showFolders } = setup();
    act(() => showFolders());

    byId("row").focus();
    byId("inbox").focus();
    const down = press("ArrowDown");

    expect(down.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(byId("inbox"));
  });

  it("leaves the sidebar's keys alone when it was not entered with Left arrow", () => {
    setup();
    byId("inbox").focus();

    const down = press("ArrowDown");

    expect(down.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(byId("inbox"));
  });
});

describe("canShowFoldersFrom", () => {
  const eventOn = (target: Element) => {
    const event = new KeyboardEvent("keydown", { key: "ArrowLeft" });
    Object.defineProperty(event, "target", { value: target });
    return event;
  };

  it("lets Left arrow show the folders from the list", () => {
    expect(canShowFoldersFrom(eventOn(byId("row")))).toBe(true);
  });

  it("keeps Left arrow as a text key in fields and the composer", () => {
    expect(canShowFoldersFrom(eventOn(byId("field")))).toBe(false);
    const composer = document.createElement("div");
    composer.setAttribute("data-email-editor-root", "");
    const button = document.createElement("button");
    composer.append(button);
    document.body.append(composer);
    expect(canShowFoldersFrom(eventOn(button))).toBe(false);
  });

  it("keeps Left arrow for widgets that move with it", () => {
    const tabs = document.createElement("div");
    tabs.setAttribute("role", "tablist");
    const tab = document.createElement("button");
    tabs.append(tab);
    document.body.append(tabs);
    expect(canShowFoldersFrom(eventOn(tab))).toBe(false);
  });

  it("leaves text selected in the reader alone", () => {
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
    } as Selection);
    expect(canShowFoldersFrom(eventOn(byId("row")))).toBe(false);
  });
});
