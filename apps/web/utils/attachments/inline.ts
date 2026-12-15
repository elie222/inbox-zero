import { isPreviewableImageType } from "@inboxzero/mail-ui/image-preview";
import { normalizeContentId } from "@inboxzero/mail-ui/inline-images";
import { decodeHtmlEntities } from "@/utils/gmail/decode";

const IGNORED_HTML_BLOCK_PATTERN =
  /<!--[\s\S]*?-->|<style\b[^>]*>[\s\S]*?<\/style>|<script\b[^>]*>[\s\S]*?<\/script>/gi;
const IMG_SRC_PATTERN =
  /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

export function extractHtmlContentIds(html: string): Set<string> {
  const contentIds = new Set<string>();
  const cleaned = html.replace(IGNORED_HTML_BLOCK_PATTERN, "");
  for (const match of cleaned.matchAll(IMG_SRC_PATTERN)) {
    const rawSrc = match[1] ?? match[2] ?? match[3];
    if (!rawSrc) continue;
    const decoded = decodeHtmlEntities(rawSrc).trim();
    if (!decoded.toLowerCase().startsWith("cid:")) continue;
    const normalized = normalizeContentId(decoded);
    if (normalized) contentIds.add(normalized);
  }
  return contentIds;
}

/**
 * Only hide an inline-disposition part from the downloadable attachment list
 * when it is a previewable image with a Content-ID referenced by an `<img src>`
 * in the HTML body. Clients like Apple Mail send PDFs and regular attachments
 * with `Content-Disposition: inline`, which would otherwise disappear.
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
  if (!isPreviewableImageType(input.mimeType)) return false;
  const contentId = normalizeContentId(input.contentId);
  if (!contentId) return false;
  if (input.html != null) {
    if (!input.html) return false;
    const referenced =
      input.htmlContentIds ?? extractHtmlContentIds(input.html);
    return referenced.has(contentId);
  }
  // A plain-text-only message cannot render cid: images inline.
  if (input.text != null) return false;
  return true;
}
