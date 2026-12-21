/**
 * The Muted view lists the Muted label's conversations, so it needs the
 * label list first. `pending`: no label id yet, so the thread list must not
 * load (it shows its loading state while labels load). `empty`: the labels
 * have loaded and there is no Muted label, because nothing was muted yet.
 */
export function getMutedViewState({
  isMutedView,
  mutedLabelId,
  labelsIsLoading,
}: {
  isMutedView: boolean;
  mutedLabelId: string | null;
  labelsIsLoading: boolean;
}) {
  const pending = isMutedView && !mutedLabelId;
  return {
    pending,
    loading: pending && labelsIsLoading,
    empty: pending && !labelsIsLoading,
  };
}
