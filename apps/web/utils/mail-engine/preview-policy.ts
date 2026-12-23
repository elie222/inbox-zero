export function shouldRestorePreview(input: {
  restoration: "pending" | "restored" | "cancelled";
  previewOpen: boolean;
  displaced: boolean;
}) {
  return (
    input.displaced && input.restoration === "pending" && !input.previewOpen
  );
}

export function downloadOwner(hasSession: boolean, isDraft: boolean) {
  return hasSession && !isDraft ? "conversation" : "row";
}
