import { expect, it } from "vitest";
import { shouldRestorePreview } from "./preview-policy";

it("defers restoration until the competing preview closes and restores only once", () => {
  const handoff = { displaced: true, restored: false };
  expect(shouldRestorePreview({ ...handoff, previewOpen: true })).toBe(false);
  expect(shouldRestorePreview({ ...handoff, previewOpen: false })).toBe(true);
  expect(
    shouldRestorePreview({ ...handoff, previewOpen: false, restored: true }),
  ).toBe(false);
});
