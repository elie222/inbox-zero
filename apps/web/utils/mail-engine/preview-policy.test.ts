import { expect, it } from "vitest";
import { shouldRestorePreview } from "./preview-policy";

it("defers restoration until the competing preview closes and restores only once", () => {
  const handoff = { displaced: true, restoration: "pending" as const };
  expect(shouldRestorePreview({ ...handoff, previewOpen: true })).toBe(false);
  expect(shouldRestorePreview({ ...handoff, previewOpen: false })).toBe(true);
  expect(
    shouldRestorePreview({
      ...handoff,
      previewOpen: false,
      restoration: "restored",
    }),
  ).toBe(false);
});

it("does not cover search results when navigation clears the overlay", () => {
  const handoff = {
    displaced: true,
    previewOpen: false,
    restoration: "cancelled" as const,
  };
  expect(shouldRestorePreview(handoff)).toBe(false);
});
