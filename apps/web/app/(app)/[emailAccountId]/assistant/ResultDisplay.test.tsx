/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupI18n } from "@lingui/core";
import { ExecutedRuleStatus } from "@/generated/prisma/enums";

const mockUseAccount = vi.fn();
const mockUseRuleDialog = vi.fn();

(globalThis as { React?: typeof React }).React = React;

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => mockUseAccount(),
}));

vi.mock("@/app/(app)/[emailAccountId]/assistant/RuleDialog", () => ({
  useRuleDialog: () => mockUseRuleDialog(),
}));

vi.mock("@/app/(app)/[emailAccountId]/assistant/group/LearnedPatterns", () => ({
  LearnedPatternsDialog: () => (
    <button type="button">View learned patterns</button>
  ),
}));

import {
  ResultDisplayContent,
  getRuleResultReasonDisplay,
} from "@/app/(app)/[emailAccountId]/assistant/ResultDisplay";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

afterEach(() => {
  cleanup();
});

describe("ResultDisplayContent", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockUseAccount.mockReturnValue({
      provider: "google",
    });

    mockUseRuleDialog.mockReturnValue({
      ruleDialog: {
        onOpen: vi.fn(),
      },
      RuleDialogComponent: () => null,
    });
  });

  it("shows the thread-skip hint for skipped results with skipped thread rules", () => {
    render(
      <ResultDisplayContent
        result={{
          createdAt: new Date("2025-01-01"),
          reason:
            "The email looks automated and part of an existing thread, so no eligible rule was selected.",
          status: ExecutedRuleStatus.SKIPPED,
          selectionMetadata: {
            isThread: true,
            skippedThreadRuleNames: ["Notification", "Newsletter"],
            continuedThreadRuleNames: [],
            learnedPatternExcludedRules: [],
            filteredConversationRuleNames: [],
            conversationFilterReason: undefined,
            remainingAiRuleNames: [],
          },
        }}
      />,
    );

    expect(screen.getByText("No match found")).toBeTruthy();
    expect(
      screen.getByText(
        "Some rules were skipped because this email is part of a thread.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "View skipped rules" }),
    ).toBeTruthy();
  });

  it("does not show the thread-skip hint when no thread rules were skipped", () => {
    render(
      <ResultDisplayContent
        result={{
          createdAt: new Date("2025-01-01"),
          reason: "No specific rule applies.",
          status: ExecutedRuleStatus.SKIPPED,
          selectionMetadata: {
            isThread: true,
            skippedThreadRuleNames: [],
            continuedThreadRuleNames: [],
            learnedPatternExcludedRules: [],
            filteredConversationRuleNames: [],
            conversationFilterReason: undefined,
            remainingAiRuleNames: [],
          },
        }}
      />,
    );

    expect(
      screen.queryByText(
        "Some rules were skipped because this email is part of a thread.",
      ),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "View skipped rules" }),
    ).toBeNull();
  });

  it("shows learned-pattern exclusions for skipped results", () => {
    render(
      <ResultDisplayContent
        result={{
          createdAt: new Date("2025-01-01"),
          reason: "A learned exclusion removed the expected system rule.",
          status: ExecutedRuleStatus.SKIPPED,
          selectionMetadata: {
            isThread: false,
            skippedThreadRuleNames: [],
            continuedThreadRuleNames: [],
            learnedPatternExcludedRules: [
              {
                ruleId: "rule-1",
                ruleName: "Notification",
                groupId: "group-1",
                groupName: "Notification",
                itemType: "FROM",
                itemValue: "updates@example.com",
              },
            ],
            filteredConversationRuleNames: [],
            conversationFilterReason: undefined,
            remainingAiRuleNames: ["Conversations"],
          },
        }}
      />,
    );

    expect(
      screen.getByText("Some rules were excluded by learned patterns."),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "View exclusions" }),
    ).toBeTruthy();
  });

  it("shows learned-pattern exclusions for applied results", () => {
    render(
      <ResultDisplayContent
        result={{
          createdAt: new Date("2025-01-01"),
          status: ExecutedRuleStatus.APPLIED,
          reason:
            "A matching rule was applied after exclusions removed others.",
          rule: {
            id: "rule-2",
            name: "Marketing",
            from: null,
            to: null,
            subject: null,
            body: null,
            instructions: "Promotional emails",
            conditionalOperator: "AND",
          } as any,
          selectionMetadata: {
            isThread: false,
            skippedThreadRuleNames: [],
            continuedThreadRuleNames: [],
            learnedPatternExcludedRules: [
              {
                ruleId: "rule-1",
                ruleName: "Notification",
                groupId: "group-1",
                groupName: "Notification",
                itemType: "FROM",
                itemValue: "updates@example.com",
              },
            ],
            filteredConversationRuleNames: [],
            conversationFilterReason: undefined,
            remainingAiRuleNames: ["Marketing"],
          },
        }}
      />,
    );

    expect(
      screen.getByText("Some rules were excluded by learned patterns."),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "View exclusions" }),
    ).toBeTruthy();
  });
});

describe("getRuleResultReasonDisplay", () => {
  it("decodes HTML entities and formats action failures for display", () => {
    expect(
      getRuleResultReasonDisplay(
        "The sender asked about the user&#x27;s maps and said &quot;thanks&quot;.\nAction failures: DRAFT_MESSAGING_CHANNEL:MESSAGING_DELIVERY_FAILED",
        i18n,
      ),
    ).toEqual({
      reason: 'The sender asked about the user\'s maps and said "thanks".',
      actionFailureMessages: [
        "The draft reply could not be sent to the messaging channel.",
      ],
    });
  });

  it("passes plain text through unchanged", () => {
    expect(
      getRuleResultReasonDisplay("The email is a newsletter.", i18n),
    ).toEqual({
      reason: "The email is a newsletter.",
      actionFailureMessages: [],
    });
  });

  it("strips literal HTML tags from the reason", () => {
    expect(
      getRuleResultReasonDisplay(
        "<div><p>The email is a <strong>newsletter</strong>.</p></div>",
        i18n,
      ).reason,
    ).toBe("The email is a newsletter.");
  });

  it("separates adjacent block elements with a space", () => {
    expect(
      getRuleResultReasonDisplay(
        "<p>Sender is known.</p><p>Rule applies.</p>",
        i18n,
      ).reason,
    ).toBe("Sender is known. Rule applies.");
  });

  it("strips tags that were HTML-encoded and collapses leftover whitespace", () => {
    expect(
      getRuleResultReasonDisplay(
        "&lt;p&gt;The sender confirmed the user&#x27;s   order.&lt;/p&gt;",
        i18n,
      ).reason,
    ).toBe("The sender confirmed the user's order.");
  });

  it("keeps malformed encoded tag-like text", () => {
    expect(getRuleResultReasonDisplay("&lt;script text", i18n).reason).toBe(
      "<script text",
    );
  });

  it("keeps comparison text that only looks like angle brackets", () => {
    expect(
      getRuleResultReasonDisplay("Priority is < 3 and score > 5.", i18n).reason,
    ).toBe("Priority is < 3 and score > 5.");
  });

  it("still parses action failures when the reason contains HTML tags", () => {
    expect(
      getRuleResultReasonDisplay(
        "<p>Rule matched.</p>\nAction failures: NOTIFY_SENDER:SEND_FAILED",
        i18n,
      ),
    ).toEqual({
      reason: "Rule matched.",
      actionFailureMessages: ["The sender notification could not be sent."],
    });
  });

  it("explains that a rule's destination folder is gone", () => {
    expect(
      getRuleResultReasonDisplay(
        "Action failures: MOVE_FOLDER:FOLDER_NOT_FOUND",
        i18n,
      ).actionFailureMessages,
    ).toEqual([
      "The email could not be moved because the folder no longer exists. Edit the rule to choose another folder.",
    ]);
  });

  it("falls back for action failure parts that match built-in object keys", () => {
    expect(
      getRuleResultReasonDisplay("Action failures: constructor:toString", i18n)
        .actionFailureMessages,
    ).toEqual(["An action could not be completed."]);
    expect(
      getRuleResultReasonDisplay(
        "Action failures: NOTIFY_SENDER:toString",
        i18n,
      ).actionFailureMessages,
    ).toEqual(["The sender notification could not be completed."]);
  });

  it("does not expose unknown internal action failure codes", () => {
    const display = getRuleResultReasonDisplay(
      "Rule matched\nAction failures: DRAFT_MESSAGING_CHANNEL:SOME_INTERNAL_CODE",
      i18n,
    );

    expect(display.reason).toBe("Rule matched");
    expect(display.actionFailureMessages).toEqual([
      "The draft reply action could not be completed.",
    ]);
    expect(display.actionFailureMessages.join(" ")).not.toContain(
      "SOME_INTERNAL_CODE",
    );
  });
});
