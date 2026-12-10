import { describe, expect, it } from "vitest";
import { NewsletterStatus } from "@/generated/prisma/enums";
import type { EmailFilter } from "@/utils/email/types";
import { GmailLabel } from "@/utils/gmail/label";
import type { EmailProvider } from "@/utils/email/types";
import {
  createNewsletterStatusMap,
  createSenderFilterLookup,
  findAutoArchiveFilters,
  findNewsletterStatus,
  findSenderLabelFilters,
} from "./filters";

describe("findNewsletterStatus", () => {
  it("matches sender addresses case-insensitively", () => {
    expect(
      findNewsletterStatus(
        [
          {
            email: "Sender@Example.COM",
            status: NewsletterStatus.UNSUBSCRIBED,
          },
        ],
        "sender@example.com",
      ),
    ).toBe(NewsletterStatus.UNSUBSCRIBED);
  });

  it("preserves a handled status when a legacy duplicate is unhandled", () => {
    expect(
      findNewsletterStatus(
        [
          { email: "sender@example.com", status: null },
          {
            email: "Sender@Example.COM",
            status: NewsletterStatus.UNSUBSCRIBED,
          },
        ],
        "SENDER@example.com",
      ),
    ).toBe(NewsletterStatus.UNSUBSCRIBED);
  });

  it("does not match invalid sender values", () => {
    expect(
      findNewsletterStatus(
        [
          {
            email: "invalid stored sender",
            status: NewsletterStatus.UNSUBSCRIBED,
          },
        ],
        "invalid message sender",
      ),
    ).toBeUndefined();
  });
});

describe("findSenderLabelFilters", () => {
  it("returns label-only filters for the sender", () => {
    const filters: EmailFilter[] = [
      {
        id: "filter-1",
        criteria: { from: "updates@example.com" },
        action: { addLabelIds: ["Label_123"] },
      },
      {
        id: "filter-2",
        criteria: { from: "other@example.com" },
        action: { addLabelIds: ["Label_456"] },
      },
    ];

    expect(
      findSenderLabelFilters(filters, "Updates <updates@example.com>"),
    ).toEqual([{ id: "filter-1", labelId: "Label_123" }]);
  });

  it("does not return auto-archive filters that also apply a label", () => {
    const filters: EmailFilter[] = [
      {
        id: "archive-filter",
        criteria: { from: "updates@example.com" },
        action: {
          removeLabelIds: [GmailLabel.INBOX],
          addLabelIds: ["Label_123"],
        },
      },
      {
        id: "label-filter",
        criteria: { from: "updates@example.com" },
        action: { addLabelIds: ["Label_456"] },
      },
    ];

    expect(findSenderLabelFilters(filters, "updates@example.com")).toEqual([
      { id: "label-filter", labelId: "Label_456" },
    ]);
  });

  it("does not match filters with empty sender criteria", () => {
    const filters: EmailFilter[] = [
      {
        id: "filter-1",
        criteria: { from: "" },
        action: { addLabelIds: ["Label_123"] },
      },
      {
        id: "filter-2",
        criteria: {},
        action: { addLabelIds: ["Label_456"] },
      },
    ];

    expect(findSenderLabelFilters(filters, "updates@example.com")).toEqual([]);
  });

  it("does not match every filter when the sender email is empty", () => {
    const filters: EmailFilter[] = [
      {
        id: "filter-1",
        criteria: { from: "updates@example.com" },
        action: { addLabelIds: ["Label_123"] },
      },
    ];

    expect(findSenderLabelFilters(filters, "")).toEqual([]);
  });
});

describe("findAutoArchiveFilters", () => {
  const gmail = { name: "google" } as EmailProvider;

  function archiveFilter(id: string, from: string): EmailFilter {
    return {
      id,
      criteria: { from },
      action: { removeLabelIds: [GmailLabel.INBOX] },
    };
  }

  it("matches each semicolon-separated sender", () => {
    const filters = [
      archiveFilter("list", "first@example.com;second@example.com"),
    ];

    for (const sender of ["first@example.com", "second@example.com"]) {
      expect(findAutoArchiveFilters(filters, sender, gmail)).toEqual(filters);
    }
  });

  it.each([
    '"first@example.com"',
    "first@example.com OR second@example.com",
    "first@example.com|second@example.com",
    "{first@example.com second@example.com}",
  ])("matches an exact sender in %s", (criterion) => {
    const filters = [archiveFilter("list", criterion)];

    expect(findAutoArchiveFilters(filters, "first@example.com", gmail)).toEqual(
      filters,
    );
    expect(findAutoArchiveFilters(filters, "irst@example.com", gmail)).toEqual(
      [],
    );
  });

  it("does not match a sender whose address is part of another sender's", () => {
    const filters = [
      archiveFilter("newsletter", "newsletter@shop.com"),
      archiveFilter("acme-com", "hello@acme.com"),
    ];

    expect(findAutoArchiveFilters(filters, "letter@shop.com", gmail)).toEqual(
      [],
    );
    expect(findAutoArchiveFilters(filters, "hello@acme.co", gmail)).toEqual([]);
  });

  it("matches a sender listed among several in one filter", () => {
    const filters = [
      archiveFilter("or", "a@shop.com OR b@shop.com"),
      archiveFilter("braces", "{c@shop.com d@shop.com}"),
      archiveFilter("pipe", "e@shop.com|f@shop.com"),
    ];

    expect(
      findAutoArchiveFilters(filters, "b@shop.com", gmail).map((f) => f.id),
    ).toEqual(["or"]);
    expect(
      findAutoArchiveFilters(filters, "d@shop.com", gmail).map((f) => f.id),
    ).toEqual(["braces"]);
    expect(
      findAutoArchiveFilters(filters, "f@shop.com", gmail).map((f) => f.id),
    ).toEqual(["pipe"]);
  });

  it("matches pre-indexed filter and newsletter status lookups", () => {
    const filters: EmailFilter[] = [
      archiveFilter("arch", "a@shop.com OR b@shop.com"),
      {
        id: "label-only",
        criteria: { from: "a@shop.com|c@shop.com" },
        action: { addLabelIds: ["Label_1"] },
      },
      {
        id: "archive-with-label",
        criteria: { from: "c@shop.com" },
        action: {
          removeLabelIds: [GmailLabel.INBOX],
          addLabelIds: ["Label_2"],
        },
      },
    ];
    const lookup = createSenderFilterLookup(filters, gmail);
    expect(lookup.findAutoArchive("B@Shop.com")?.id).toBe("arch");
    expect(lookup.findAutoArchive("c@shop.com")?.id).toBe("archive-with-label");
    expect(lookup.findLabelFilters("a@shop.com")).toEqual([
      { id: "label-only", labelId: "Label_1" },
    ]);
    expect(lookup.findLabelFilters("c@shop.com")).toEqual([
      { id: "label-only", labelId: "Label_1" },
    ]);

    const statusMap = createNewsletterStatusMap([
      { email: "a@shop.com", status: null },
      { email: "A@SHOP.COM", status: NewsletterStatus.APPROVED },
    ]);
    expect(statusMap.get("a@shop.com")).toBe(NewsletterStatus.APPROVED);
  });
});
