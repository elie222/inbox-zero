import DOMPurify from "dompurify";
import { linkifyHtml } from "./linkify";

export function sanitizeMailHtml(html: string) {
  const root = DOMPurify.sanitize(stripNestedDocumentShells(html), {
    USE_PROFILES: { html: true },
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
  }) as HTMLElement;

  // Tracking pixels only report opens. Dropping them keeps that signal from
  // the sender, and a pixel that fails to load can't paint a broken frame.
  for (const image of root.querySelectorAll("img")) {
    if (isTrackingPixel(image)) image.remove();
  }

  linkifyHtml(root);

  return `<!doctype html>${root.outerHTML}`;
}

function isTrackingPixel(image: HTMLImageElement) {
  return (
    isAtMostOnePixel(image.getAttribute("width") ?? image.style.width) &&
    isAtMostOnePixel(image.getAttribute("height") ?? image.style.height)
  );
}

function isAtMostOnePixel(value: string) {
  const size = Number.parseFloat(value);
  return Number.isFinite(size) && size <= 1 && !value.trim().endsWith("%");
}

const OUTER_DOCUMENT_START =
  /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\b[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:html|head|body)\b/i;
const BODY_OPEN_TAG = /<body\b[^>]*>/i;

// Quoted replies sometimes embed a full HTML document inside a <blockquote>.
// HTML5 merges nested <html>/<body> attributes onto the root document, letting
// a quoted message's inline styles and <head> stylesheets bleed onto the reply.
function stripNestedDocumentShells(html: string) {
  if (!OUTER_DOCUMENT_START.test(html)) {
    return stripDocumentShellTags(html);
  }
  const bodyMatch = BODY_OPEN_TAG.exec(html);
  if (!bodyMatch) return html;
  const bodyContentStart = bodyMatch.index + bodyMatch[0].length;
  return (
    html.slice(0, bodyContentStart) +
    stripDocumentShellTags(html.slice(bodyContentStart))
  );
}

function stripDocumentShellTags(html: string) {
  return html
    .replace(/<!doctype\b[^>]*>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<\/?(?:html|head|body)\b[^>]*>/gi, "");
}
