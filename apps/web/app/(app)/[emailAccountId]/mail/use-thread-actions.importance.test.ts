import { setupI18n } from "@lingui/core";
import { describe, expect, it } from "vitest";
import {
  IMPORTANT_LABEL_ID,
  importanceAction,
  type ThreadActionTarget,
} from "./use-thread-actions";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("importanceAction", () => {
  it("marks important with an undo that takes the marker off again", () => {
    const action = importanceAction(true, false);
    const [step] = action.steps;

    expect(step.change).toEqual({
      kind: "set_membership",
      membership: "label",
      id: IMPORTANT_LABEL_ID,
      present: true,
    });
    expect(step.compensation).toEqual({ ...step.change, present: false });
    expect(action.done(i18n, 1)).toBe("Moved to Important");
    expect(action.done(i18n, 4)).toBe("Moved 4 conversations to Important");
  });

  it("undoes only conversations the move changed", () => {
    const [step] = importanceAction(false, true).steps;
    const target = (labelIds: string[]): ThreadActionTarget => ({
      emailAccountId: "a",
      key: "k",
      labelIds,
      messageIds: ["m"],
      threadId: "t",
    });

    expect(step.compensates?.(target(["IMPORTANT"]))).toBe(true);
    expect(step.compensates?.(target([]))).toBe(false);
  });

  it("says where the conversations went", () => {
    const action = importanceAction(false, true);
    expect(action.removesFromView).toBe(true);
    expect(action.done(i18n, 1)).toBe("Moved to Other");
  });
});
