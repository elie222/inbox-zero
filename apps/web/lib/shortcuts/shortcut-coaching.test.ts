// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findClickedShortcut,
  isShortcutCoachingEnabled,
  setShortcutCoachingEnabled,
  shortcutCoachingKeys,
  takeShortcutCoaching,
} from "./shortcut-coaching";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("takeShortcutCoaching", () => {
  it("shows the hint for an action once a day", () => {
    const morning = new Date(2026, 11, 17, 9);
    const evening = new Date(2026, 11, 17, 18);
    const nextDay = new Date(2026, 11, 18, 9);

    expect(takeShortcutCoaching("archive", { now: morning })).toBe(true);
    expect(takeShortcutCoaching("archive", { now: evening })).toBe(false);
    expect(takeShortcutCoaching("archive", { now: nextDay })).toBe(true);
  });

  it("counts each action on its own", () => {
    const now = new Date(2026, 11, 17, 9);

    expect(takeShortcutCoaching("archive", { now })).toBe(true);
    expect(takeShortcutCoaching("star", { now })).toBe(true);
    expect(takeShortcutCoaching("star", { now })).toBe(false);
  });

  it("forgets earlier days so the record stays small", () => {
    takeShortcutCoaching("archive", { now: new Date(2026, 11, 16, 9) });
    takeShortcutCoaching("star", { now: new Date(2026, 11, 17, 9) });

    const stored = JSON.parse(
      window.localStorage.getItem("inbox-zero:shortcut-coaching:shown") ?? "",
    );
    expect(stored).toEqual({ star: "2026-12-17" });
  });

  it("stays quiet once hints are switched off", () => {
    setShortcutCoachingEnabled(false);

    expect(isShortcutCoachingEnabled()).toBe(false);
    expect(takeShortcutCoaching("archive")).toBe(false);

    setShortcutCoachingEnabled(true);
    expect(takeShortcutCoaching("archive")).toBe(true);
  });

  it("recovers from a damaged record", () => {
    window.localStorage.setItem("inbox-zero:shortcut-coaching:shown", "{oops");

    expect(takeShortcutCoaching("archive")).toBe(true);
  });

  it("does nothing without storage", () => {
    expect(takeShortcutCoaching("archive", { storage: null })).toBe(false);
  });
});

describe("findClickedShortcut", () => {
  it("names the shortcut of a clicked control", () => {
    document.body.innerHTML =
      '<button type="button" data-shortcut-id="archive"><svg><path></path></svg></button>';
    const icon = document.querySelector("path");

    expect(findClickedShortcut(click(icon))).toBe("archive");
  });

  it("finds a menu item's shortcut through the key hint it shows", () => {
    document.body.innerHTML =
      '<div role="menuitem"><span>Star</span><span data-shortcut-id="star">S</span></div>';

    expect(findClickedShortcut(click(document.querySelector("span")))).toBe(
      "star",
    );
  });

  it("ignores a click on a list row that holds a marked checkbox", () => {
    document.body.innerHTML =
      '<div role="option"><button type="button" role="checkbox" data-shortcut-id="select"></button><span>Subject line</span></div>';

    expect(
      findClickedShortcut(click(document.querySelector("span"))),
    ).toBeNull();
  });

  it("names the checkbox's own shortcut when the checkbox is clicked", () => {
    document.body.innerHTML =
      '<div role="option"><button type="button" role="checkbox" data-shortcut-id="select"><svg></svg></button><span>Subject line</span></div>';

    expect(findClickedShortcut(click(document.querySelector("svg")))).toBe(
      "select",
    );
  });

  it("ignores a key hint inside a control that is not a menu item", () => {
    document.body.innerHTML =
      '<button type="button"><span>Open</span><span data-shortcut-id="archive">E</span></button>';

    expect(
      findClickedShortcut(click(document.querySelector("span"))),
    ).toBeNull();
  });

  it("ignores a keyboard activation", () => {
    document.body.innerHTML =
      '<button type="button" data-shortcut-id="archive">Done</button>';

    expect(
      findClickedShortcut(click(document.querySelector("button"), 0)),
    ).toBeNull();
  });

  it("ignores a touch", () => {
    document.body.innerHTML =
      '<button type="button" data-shortcut-id="archive">Done</button>';
    const event = click(document.querySelector("button"));
    Object.defineProperty(event, "pointerType", { value: "touch" });

    expect(findClickedShortcut(event)).toBeNull();
  });

  it("ignores a control without a shortcut inside a marked container", () => {
    document.body.innerHTML =
      '<div data-shortcut-id="archive"><button type="button">Other</button></div>';

    expect(findClickedShortcut(click(document.querySelector("button")))).toBe(
      null,
    );
  });

  it("ignores an id the registry does not know", () => {
    document.body.innerHTML =
      '<button type="button" data-shortcut-id="notAShortcut">x</button>';

    expect(
      findClickedShortcut(click(document.querySelector("button"))),
    ).toBeNull();
  });
});

describe("shortcutCoachingKeys", () => {
  it("names the keys as the help dialog does", () => {
    expect(shortcutCoachingKeys("archive")).toBe("E");
    expect(shortcutCoachingKeys("goToInbox")).toBe("G I");
  });
});

function click(target: Element | null, detail = 1) {
  if (!target) throw new Error("No target");
  const event = new MouseEvent("click", { bubbles: true, detail });
  target.dispatchEvent(event);
  return event;
}
