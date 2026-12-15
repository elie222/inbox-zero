import { isPreviewableImageType } from "@inboxzero/mail-ui/image-preview";
import { normalizeContentId } from "@inboxzero/mail-ui/inline-images";
import { decodeHtmlEntities } from "@/utils/gmail/decode";

/**
 * Single-pass O(n) scanner for `<img src="cid:...">` references.
 * Skips HTML comments, `<style>`, and `<script>` blocks without backtracking,
 * so unterminated tags cannot cause quadratic scanning.
 */
export function extractHtmlContentIds(html: string): Set<string> {
  const contentIds = new Set<string>();
  const lower = html.toLowerCase();
  let pos = 0;

  while (pos < lower.length) {
    const lt = lower.indexOf("<", pos);
    if (lt === -1) break;

    if (lower.startsWith("<!--", lt)) {
      const end = lower.indexOf("-->", lt + 4);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }

    if (isTagStart(lower, lt, "style")) {
      const close = findClosingTagEnd(lower, lt + 6, "style");
      if (close === -1) break;
      pos = close + 1;
      continue;
    }

    if (isTagStart(lower, lt, "script")) {
      const close = findClosingTagEnd(lower, lt + 7, "script");
      if (close === -1) break;
      pos = close + 1;
      continue;
    }

    if (isTagStart(lower, lt, "img")) {
      const gt = findTagEnd(lower, lt + 4);
      if (gt === -1) break;
      const src = extractSrcAttribute(lower, lt + 4, gt);
      if (src) {
        const decoded = decodeHtmlEntities(src).trim();
        if (decoded.toLowerCase().startsWith("cid:")) {
          const normalized = normalizeContentId(decoded);
          if (normalized) contentIds.add(normalized);
        }
      }
      pos = gt + 1;
      continue;
    }

    if (isHtmlTagOpener(lower, lt)) {
      const gt = findTagEnd(lower, lt + 1);
      if (gt === -1) break;
      pos = gt + 1;
      continue;
    }

    pos = lt + 1;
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

function isTagStart(lower: string, lt: number, tag: string): boolean {
  const after = lt + 1 + tag.length;
  if (!lower.startsWith(tag, lt + 1)) return false;
  if (after >= lower.length) return false;
  const ch = lower.charCodeAt(after);
  return ch === 62 || ch === 47 || ch <= 32; // '>' | '/' | whitespace
}

function isHtmlTagOpener(lower: string, lt: number): boolean {
  const next = lower.charCodeAt(lt + 1);
  return (
    (next >= 97 && next <= 122) || // a-z
    next === 47 || // /
    next === 33 || // !
    next === 63 // ?
  );
}

function findClosingTagEnd(lower: string, from: number, tag: string): number {
  const needle = `</${tag}`;
  let searchFrom = from;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(needle, searchFrom);
    if (idx === -1) return -1;
    const after = idx + needle.length;
    if (after < lower.length) {
      const ch = lower.charCodeAt(after);
      if (ch === 62 || ch === 47 || ch <= 32) {
        return lower.indexOf(">", after);
      }
    }
    searchFrom = after;
  }
  return -1;
}

function findTagEnd(lower: string, start: number): number {
  let quote = 0;
  let expectValue = false;
  for (let i = start; i < lower.length; i++) {
    const ch = lower.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
      continue;
    }
    if (ch === 62) return i;
    if (expectValue) {
      if (ch <= 32) continue;
      if (ch === 34 || ch === 39) quote = ch;
      expectValue = false;
      continue;
    }
    if (ch === 61) expectValue = true;
  }
  return -1;
}

function extractSrcAttribute(
  lower: string,
  start: number,
  end: number,
): string | undefined {
  let i = start;
  while (i < end) {
    while (i < end && lower.charCodeAt(i) <= 32) i++;
    if (i >= end) break;
    const nameStart = i;
    while (i < end && !isAttrNameTerminator(lower.charCodeAt(i))) i++;
    const name = lower.slice(nameStart, i);
    while (i < end && lower.charCodeAt(i) <= 32) i++;
    if (i >= end || lower.charCodeAt(i) !== 61) {
      // Boolean attribute without '='; advance past stray delimiters.
      if (i === nameStart) i++;
      continue;
    }
    i++; // skip '='
    while (i < end && lower.charCodeAt(i) <= 32) i++;
    if (i >= end) break;

    const quote = lower.charCodeAt(i);
    let valueStart: number;
    let valueEnd: number;
    if (quote === 34 || quote === 39) {
      valueStart = i + 1;
      const closing = lower.indexOf(quote === 34 ? '"' : "'", valueStart);
      valueEnd = closing !== -1 && closing < end ? closing : end;
      i = valueEnd < end ? valueEnd + 1 : end;
    } else {
      valueStart = i;
      while (i < end && lower.charCodeAt(i) > 32) i++;
      valueEnd = i;
    }

    if (name === "src") return lower.slice(valueStart, valueEnd);
  }
  return;
}

function isAttrNameTerminator(ch: number): boolean {
  return ch <= 32 || ch === 61 || ch === 47 || ch === 62;
}
