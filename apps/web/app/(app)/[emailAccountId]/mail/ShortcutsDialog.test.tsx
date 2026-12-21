// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { afterEach, describe, expect, it } from "vitest";
import { shortcutsDialogOpenAtom } from "@/store/command-palette";
import { ShortcutsDialog } from "./ShortcutsDialog";

afterEach(cleanup);

describe("ShortcutsDialog", () => {
  it("shows an alternate beside a key that is awkward on other layouts", () => {
    renderDialog();

    const row = screen.getByText("Remove label, next").parentElement;
    if (!row) throw new Error("Row not rendered");
    expect(within(row).getByText("[")).toBeTruthy();
    expect(within(row).getByText("or")).toBeTruthy();
    expect(within(row).getByText("⇧Q")).toBeTruthy();
  });

  it("shows a key every layout types alike on its own", () => {
    renderDialog();

    const row = screen.getByText("Mark done").parentElement;
    if (!row) throw new Error("Row not rendered");
    expect(within(row).queryByText("or")).toBeNull();
  });
});

function renderDialog() {
  const store = createStore();
  store.set(shortcutsDialogOpenAtom, true);
  return render(
    <Provider store={store}>
      <ShortcutsDialog />
    </Provider>,
  );
}
