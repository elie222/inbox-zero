import { normalizeContentId } from "@inboxzero/mail-ui/inline-images";

const CID_REFERENCE_PATTERN = /cid:([^"'\s)>]+)/gi;

export function extractHtmlContentIds(html: string): Set<string> {
  const contentIds = new Set<string>();
  for (const match of html.matchAll(CID_REFERENCE_PATTERN)) {
    const normalized = normalizeContentId(match[1]);
    if (normalized) contentIds.add(normalized);
  }
  return contentIds;
}

/**
 * Only hide an inline-disposition part from the downloadable attachment list
 * when it is an image with a Content-ID that the HTML body can render inline.
 * Clients like Apple Mail send PDFs and regular attachments with
 * `Content-Disposition: inline`, which would otherwise disappear.
 */
export function isEmbeddedInlineAttachment(input: {
  inline: boolean;
  mimeType: string;
  contentId?: string | null;
  html?: string | null;
  text?: string | null;
  htmlContentIds?: ReadonlySet<string>;
}): boolean {
  if (!input.inline) return false;
  const mimeType = input.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!mimeType.startsWith("image/")) return false;
  const contentId = normalizeContentId(input.contentId);
  if (!contentId) return false;
  if (input.html) {
    const referenced =
      input.htmlContentIds ?? extractHtmlContentIds(input.html);
    return referenced.has(contentId);
  }
  // A plain-text-only message cannot render cid: images inline.
  if (input.text) return false;
  return true;
}
