// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { Tooltip } from "@/components/Tooltip";
import { TooltipProvider } from "@/components/ui/tooltip";
import { setShortcutCoachingEnabled } from "@/lib/shortcuts/shortcut-coaching";
import { ShortcutCoach } from "./ShortcutCoach";

vi.mock("sonner", () => ({ toast: vi.fn() }));

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(toast).mockClear();
  window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as never;
});

afterEach(cleanup);

describe("ShortcutCoach", () => {
  it("names the key after a mouse click on a control with a shortcut", () => {
    renderCoach();

    fireEvent.click(screen.getByRole("button", { name: "Done" }), {
      detail: 1,
    });

    expect(toast).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith("Next time press E", expect.anything());
  });

  it("shows the hint for one action only once a day", () => {
    renderCoach();
    const button = screen.getByRole("button", { name: "Done" });

    fireEvent.click(button, { detail: 1 });
    fireEvent.click(button, { detail: 1 });

    expect(toast).toHaveBeenCalledOnce();
  });

  it("stays quiet once hints are off", () => {
    setShortcutCoachingEnabled(false);
    renderCoach();

    fireEvent.click(screen.getByRole("button", { name: "Done" }), {
      detail: 1,
    });

    expect(toast).not.toHaveBeenCalled();
  });

  it("stays quiet on a device without a mouse or trackpad", () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as never;
    renderCoach();

    fireEvent.click(screen.getByRole("button", { name: "Done" }), {
      detail: 1,
    });

    expect(toast).not.toHaveBeenCalled();
  });
});

function renderCoach() {
  return render(
    <TooltipProvider>
      <ShortcutCoach />
      <Tooltip shortcuts={["archive"]}>
        <button type="button">Done</button>
      </Tooltip>
    </TooltipProvider>,
  );
}
