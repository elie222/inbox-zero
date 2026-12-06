/** @vitest-environment jsdom */

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MailAccountTabs } from "./MailAccountTabs";

(globalThis as { React?: typeof React }).React = React;

const accounts = [
  { id: "first", email: "first@example.com", image: null },
  { id: "second", email: "second@example.com", image: null },
] as unknown as Parameters<typeof MailAccountTabs>[0]["accounts"];

// jsdom does not lay out, so it has no scrolling to stub over.
Element.prototype.scrollIntoView = vi.fn();

afterEach(cleanup);

describe("MailAccountTabs", () => {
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
