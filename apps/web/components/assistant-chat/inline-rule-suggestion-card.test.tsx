/** @vitest-environment jsdom */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSubmitTextMessage = vi.hoisted(() => vi.fn());

vi.mock("@/providers/ChatProvider", () => ({
  useChat: () => ({ submitTextMessage: mockSubmitTextMessage }),
}));

import { InlineRuleSuggestionCard } from "@/components/assistant-chat/inline-rule-suggestion-card";

describe("InlineRuleSuggestionCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSubmitTextMessage.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it("displays and submits the exact same full label and notification destination on Approve", async () => {
    render(
      <InlineRuleSuggestionCard
        name="Neighborhood Updates"
        when="Emails from the neighborhood association"
        label={"Neighborhood\n  Updates"}
        notify="#neighborhood-association-alerts"
        archive="true"
      />,
    );

    expect(screen.getByText("Label as 'Neighborhood Updates'")).toBeTruthy();
    expect(
      screen.getByText("Notify on #neighborhood-association-alerts"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => {
      expect(mockSubmitTextMessage).toHaveBeenCalledTimes(1);
    });

    const submittedMessage = mockSubmitTextMessage.mock.calls[0]?.[0];
    expect(submittedMessage).toContain(
      "It should do: Label as 'Neighborhood Updates', Archive, Notify on #neighborhood-association-alerts",
    );
    expect(submittedMessage).not.toContain("Neighborhood Up...");
    expect(submittedMessage).not.toContain("#neighborhood-asso...");
  });
});
