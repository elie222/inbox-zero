export function shouldRestorePreview(input: {
  restored: boolean;
  previewOpen: boolean;
  displaced: boolean;
}) {
  return input.displaced && !input.restored && !input.previewOpen;
}
