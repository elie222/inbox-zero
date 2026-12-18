import { describe, expect, it } from "vitest";
import { planListAction } from "./whole-view-actions";

const wholeView = { isAllInView: true, canRunOnWholeView: true };

describe("planListAction", () => {
  it("runs Done, Trash and Mark read or unread on the server for the whole view", () => {
    expect(planListAction("done", wholeView)).toEqual({
      type: "whole_view",
      action: "archive_threads",
    });
    expect(planListAction("trash", wholeView)).toEqual({
      type: "whole_view",
      action: "trash_threads",
    });
    expect(planListAction("mark_read", wholeView)).toEqual({
      type: "whole_view",
      action: "mark_read_threads",
    });
    expect(planListAction("mark_unread", wholeView)).toEqual({
      type: "whole_view",
      action: "mark_unread_threads",
    });
  });

  it("refuses any other action rather than applying it to the loaded rows only", () => {
    expect(planListAction("other", wholeView)).toEqual({ type: "refuse" });
    expect(
      planListAction("done", { isAllInView: true, canRunOnWholeView: false }),
    ).toEqual({ type: "refuse" });
  });

  it("acts on the selected rows without Select all", () => {
    expect(
      planListAction("other", { isAllInView: false, canRunOnWholeView: true }),
    ).toEqual({ type: "loaded" });
  });
});
