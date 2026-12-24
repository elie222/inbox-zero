import { describe, expect, it } from "vitest";
import {
  nextOptimisticArchivePhase,
  reconcileFocusedIndex,
  reconcileSelectionAnchors,
  shouldRollbackReaderAfterFailedRemoval,
} from "./mail-ui-policy";

describe("mail-ui-policy", () => {
  it("holds admitted archive hidden until source drops it or undo restores it", () => {
    let phase = nextOptimisticArchivePhase("visible", { type: "submit" });
    expect(phase).toBe("hiding");

    phase = nextOptimisticArchivePhase(phase, {
      type: "admitted",
      stillInSource: true,
    });
    expect(phase).toBe("awaiting_snapshot");

    phase = nextOptimisticArchivePhase(phase, {
      type: "source_updated",
      inSource: true,
    });
    expect(phase).toBe("awaiting_snapshot");

    phase = nextOptimisticArchivePhase(phase, {
      type: "source_updated",
      inSource: false,
    });
    expect(phase).toBe("visible");
  });

  it("remembers source removal during hiding so new mail before admission is not hidden", () => {
    let phase = nextOptimisticArchivePhase("visible", { type: "submit" });
    phase = nextOptimisticArchivePhase(phase, {
      type: "source_updated",
      inSource: false,
    });
    expect(phase).toBe("hiding_dropped");
    // New mail brings the thread back before admission resolves.
    phase = nextOptimisticArchivePhase(phase, {
      type: "source_updated",
      inSource: true,
    });
    phase = nextOptimisticArchivePhase(phase, {
      type: "admitted",
      stillInSource: true,
    });
    expect(phase).toBe("visible");
  });

  it("preserves focus key across a momentarily empty list", () => {
    expect(
      reconcileFocusedIndex({
        previousKey: "b",
        focusedIndex: 2,
        orderedIds: [],
      }),
    ).toEqual({ key: "b", index: 2 });
  });

  it("never rolls back the reader once the advanced thread settled or elapsed time exceeded the threshold", () => {
    expect(
      shouldRollbackReaderAfterFailedRemoval({
        removedOpenKey: "A",
        queuedOpenThread: false,
        stayedWhereAdvanced: true,
        advancedThreadSettled: false,
        elapsedMs: 120,
      }),
    ).toBe(true);

    expect(
      shouldRollbackReaderAfterFailedRemoval({
        removedOpenKey: "A",
        queuedOpenThread: false,
        stayedWhereAdvanced: true,
        advancedThreadSettled: true,
        elapsedMs: 120,
      }),
    ).toBe(false);

    expect(
      shouldRollbackReaderAfterFailedRemoval({
        removedOpenKey: "A",
        queuedOpenThread: false,
        stayedWhereAdvanced: true,
        advancedThreadSettled: false,
        elapsedMs: 600,
      }),
    ).toBe(false);
  });

  it("keeps focus and selection anchors pinned by key when rows insert above", () => {
    expect(
      reconcileFocusedIndex({
        previousKey: "b",
        focusedIndex: 1,
        orderedIds: ["x", "y", "a", "b", "c"],
      }),
    ).toEqual({ key: "b", index: 3 });

    expect(
      reconcileSelectionAnchors({
        orderedIds: ["x", "a", "b", "c"],
        selectedIds: ["b"],
        anchorKey: "b",
        baseSelection: ["a", "b"],
        lastToggledKey: "b",
      }),
    ).toEqual({
      selectedIds: ["b"],
      anchorKey: "b",
      baseSelection: ["a", "b"],
      lastToggledKey: "b",
    });
  });
});
