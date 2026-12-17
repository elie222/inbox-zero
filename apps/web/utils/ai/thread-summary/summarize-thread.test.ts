import { describe, expect, it } from "vitest";
import { cleanSummary } from "./summarize-thread";

describe("cleanSummary", () => {
  it("drops a remark about the task before the sentence", () => {
    expect(
      cleanSummary(
        "Conversation summary line was provided; the billing team will follow up after the holidays.",
      ),
    ).toBe("The billing team will follow up after the holidays.");
    expect(cleanSummary("Summary: you owe nothing yet.")).toBe(
      "You owe nothing yet.",
    );
    expect(cleanSummary("Here is the summary: they accepted.")).toBe(
      "They accepted.",
    );
  });

  it("keeps a sentence that only mentions a summary later on", () => {
    expect(cleanSummary("They sent the summary of the  meeting.")).toBe(
      "They sent the summary of the meeting.",
    );
  });
});
