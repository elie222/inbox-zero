import { describe, expect, it } from "vitest";
import {
  estimateBodyLength,
  isThreadSummaryEligible,
  THREAD_SUMMARY_LONG_BODY_CHARS,
} from "./eligibility";

describe("isThreadSummaryEligible", () => {
  it("summarizes conversations of three or more messages", () => {
    expect(
      isThreadSummaryEligible({ messageCount: 3, longestBodyLength: 40 }),
    ).toBe(true);
  });

  it("summarizes a single long message", () => {
    expect(
      isThreadSummaryEligible({
        messageCount: 1,
        longestBodyLength: THREAD_SUMMARY_LONG_BODY_CHARS,
      }),
    ).toBe(true);
  });

  it("leaves short exchanges alone", () => {
    expect(
      isThreadSummaryEligible({ messageCount: 2, longestBodyLength: 600 }),
    ).toBe(false);
    expect(
      isThreadSummaryEligible({ messageCount: 0, longestBodyLength: 0 }),
    ).toBe(false);
  });
});

describe("estimateBodyLength", () => {
  it("counts the readable text of an html body, not its markup", () => {
    const html = `<html><head><style>.a{color:red}</style></head><body><table><tr><td style="padding:24px"><p>Hello   there</p></td></tr></table></body></html>`;
    expect(estimateBodyLength({ textHtml: html })).toBe("Hello there".length);
  });

  it("measures the html part first, as the server does, and falls back to plain text and the snippet", () => {
    expect(estimateBodyLength({ textPlain: "abc", textHtml: "<p>a</p>" })).toBe(
      1,
    );
    expect(estimateBodyLength({ textPlain: "abc" })).toBe(3);
    expect(estimateBodyLength({ snippet: "short preview" })).toBe(13);
  });

  it("leaves out the quoted history of a plain text reply", () => {
    const history = "Earlier message text. ".repeat(100);
    expect(
      estimateBodyLength({
        textPlain: `Sounds good.\n\nOn Mon, Jan 5, 2026 at 9:00 AM Sender <sender@example.com> wrote:\n> ${history}`,
      }),
    ).toBe("Sounds good.".length);
    expect(
      estimateBodyLength({
        textPlain: `Agreed.\n\n-----Original Message-----\nFrom: Sender\n\n${history}`,
      }),
    ).toBe("Agreed.".length);
    expect(
      estimateBodyLength({ textPlain: "Yes.\n> quoted line\n>> older line" }),
    ).toBe("Yes.".length);
  });

  it("leaves out quoted html, nested blockquotes included", () => {
    const history = "Earlier message text. ".repeat(100);
    const html = `<div>Sounds good.</div><div class="gmail_quote"><blockquote>${history}<blockquote>${history}</blockquote></blockquote></div>`;
    expect(estimateBodyLength({ textHtml: html })).toBe("Sounds good.".length);
  });

  it("counts forwarded text, which the server keeps too", () => {
    const forwarded = "The quarterly report shows higher costs. ".repeat(60);
    const length = estimateBodyLength({
      textPlain: `FYI.\n\n---------- Forwarded message ---------\nFrom: Sender <sender@example.com>\n\n${forwarded}`,
    });
    expect(length).toBeGreaterThanOrEqual(THREAD_SUMMARY_LONG_BODY_CHARS);
  });
});
