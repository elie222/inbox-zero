import type { MailRemoteImages } from "@/generated/prisma/enums";

/**
 * Superhuman's Image Settings for the reader. ALWAYS loads remote images
 * through the image proxy, ASK holds them back behind a "Load images" bar
 * per message, NEVER holds them back with no bar. Tracking pixels are
 * stripped by the sanitizer in every mode.
 */
export type RemoteImagesSetting = MailRemoteImages;

export const REMOTE_IMAGES_SETTINGS: readonly RemoteImagesSetting[] = [
  "ALWAYS",
  "ASK",
  "NEVER",
];

/** "load" sends the message through the image proxy; "block" never fetches. */
export type RemoteImagePolicy = "load" | "block";

const LOADED_MESSAGES_LIMIT = 200;
// Messages the user chose to load images for, kept for the session so a
// re-render or reopening the conversation does not hide them again.
const loadedMessageIds = new Set<string>();

export function remoteImagePolicy({
  setting,
  loadedForMessage,
}: {
  setting: RemoteImagesSetting;
  loadedForMessage: boolean;
}): RemoteImagePolicy {
  if (setting === "ALWAYS") return "load";
  if (setting === "ASK" && loadedForMessage) return "load";
  return "block";
}

/** Whether the message shows the "Load images" bar. */
export function showsLoadImagesBar({
  setting,
  hasRemoteImages,
  loadedForMessage,
}: {
  setting: RemoteImagesSetting | undefined;
  hasRemoteImages: boolean;
  loadedForMessage: boolean;
}): boolean {
  return setting === "ASK" && hasRemoteImages && !loadedForMessage;
}

export function rememberRemoteImagesLoaded(messageId: string) {
  loadedMessageIds.delete(messageId);
  loadedMessageIds.add(messageId);
  while (loadedMessageIds.size > LOADED_MESSAGES_LIMIT) {
    const oldest = loadedMessageIds.values().next().value;
    if (oldest === undefined) break;
    loadedMessageIds.delete(oldest);
  }
}

export function remoteImagesLoadedFor(messageId: string): boolean {
  return loadedMessageIds.has(messageId);
}

export function forgetLoadedRemoteImagesForTest() {
  loadedMessageIds.clear();
}
