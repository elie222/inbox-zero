import { describe, expect, it } from "vitest";
import { getMutedViewState } from "./muted-view";

describe("getMutedViewState", () => {
  it("waits for the label list instead of showing the empty state", () => {
    expect(
      getMutedViewState({
        isMutedView: true,
        mutedLabelId: null,
        labelsIsLoading: true,
      }),
    ).toEqual({ pending: true, loading: true, empty: false });
  });

  it("shows the empty state once labels loaded without a Muted label", () => {
    expect(
      getMutedViewState({
        isMutedView: true,
        mutedLabelId: null,
        labelsIsLoading: false,
      }),
    ).toEqual({ pending: true, loading: false, empty: true });
  });

  it("lists the label's conversations once the label is known", () => {
    expect(
      getMutedViewState({
        isMutedView: true,
        mutedLabelId: "Label_m",
        labelsIsLoading: true,
      }),
    ).toEqual({ pending: false, loading: false, empty: false });
  });

  it("leaves other views alone", () => {
    expect(
      getMutedViewState({
        isMutedView: false,
        mutedLabelId: null,
        labelsIsLoading: true,
      }),
    ).toEqual({ pending: false, loading: false, empty: false });
  });
});
