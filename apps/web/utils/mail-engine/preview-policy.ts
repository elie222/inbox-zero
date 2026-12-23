export type PreviewRestoration = "pending" | "restored" | "cancelled";

export function canAutoReadPreview(
  restoration: PreviewRestoration,
  displaced: boolean | undefined,
) {
  return restoration === "pending" && displaced === false;
}

export function shouldRestorePreview(input: {
  restoration: PreviewRestoration;
  previewOpen: boolean;
  displaced: boolean;
}) {
  return (
    input.displaced && input.restoration === "pending" && !input.previewOpen
  );
}
