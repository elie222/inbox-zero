import { describe, expect, it } from "vitest";
import { GmailLabel } from "@/utils/gmail/label";
import { planSenderImportanceFilters } from "./importance-filters";

const SENDER = "news@vendor.example";

describe("planSenderImportanceFilters", () => {
  it("replaces an importance-only filter for exactly this sender", () => {
    expect(
      planSenderImportanceFilters(
        [
          {
            id: "f1",
            criteria: { from: " News@Vendor.example " },
            action: { removeLabelIds: [GmailLabel.IMPORTANT] },
          },
        ],
        SENDER,
      ),
    ).toEqual({ deleteIds: ["f1"], recreate: [] });
  });

  it("keeps every other action of a sender filter", () => {
    const plan = planSenderImportanceFilters(
      [
        {
          id: "f2",
          criteria: { from: SENDER },
          action: {
            addLabelIds: [GmailLabel.IMPORTANT, "Label_1"],
            forward: "someone@example.com",
          },
        },
      ],
      SENDER,
    );

    expect(plan.deleteIds).toEqual([]);
    expect(plan.recreate).toEqual([
      {
        oldId: "f2",
        filter: {
          criteria: { from: SENDER },
          action: { addLabelIds: ["Label_1"], forward: "someone@example.com" },
        },
      },
    ]);
  });

  it("leaves filters with more conditions, other senders and no importance alone", () => {
    expect(
      planSenderImportanceFilters(
        [
          {
            id: "narrow",
            criteria: { from: SENDER, query: "has:attachment" },
            action: { addLabelIds: [GmailLabel.IMPORTANT] },
          },
          {
            id: "other-sender",
            criteria: { from: "someone@example.com" },
            action: { addLabelIds: [GmailLabel.IMPORTANT] },
          },
          {
            id: "label-only",
            criteria: { from: SENDER },
            action: { addLabelIds: ["Label_1"] },
          },
        ],
        SENDER,
      ),
    ).toEqual({ deleteIds: [], recreate: [] });
  });
});
