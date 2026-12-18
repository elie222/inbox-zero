// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isShortcutCoachingEnabled } from "@/lib/shortcuts/shortcut-coaching";
import { KeyboardHintsSection } from "./KeyboardHintsSection";

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe("KeyboardHintsSection", () => {
  it("switches keyboard hints off and on", () => {
    render(<KeyboardHintsSection />);
    const toggle = screen.getByRole("switch", {
      name: "Toggle keyboard hints",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);
    expect(isShortcutCoachingEnabled()).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);
    expect(isShortcutCoachingEnabled()).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });
});
