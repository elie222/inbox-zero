import { linkifyPlainText } from "@inboxzero/mail-ui/linkify";
import { getSafeEmailLinkUrl } from "@inboxzero/mail-ui/safe-link-url";

export type MessageLink = { url: string; label: string };

// Text in these elements is shown as code or styling, or is already a link, so
// the reader does not turn a URL in it into a link either.
const NON_LINKABLE_ANCESTORS =
  "a, button, code, kbd, pre, samp, script, style, textarea, title";

/**
 * The links a reader can follow in one message, for Open links & attachments.
 * Only addresses the message view would open are listed (http, https and
 * mailto), once each, in the order they appear.
 */
export function getMessageLinks(message: {
  textHtml?: string | null;
  textPlain?: string | null;
}): MessageLink[] {
  const found = message.textHtml?.trim()
    ? getHtmlLinks(message.textHtml)
    : getTextLinks(message.textPlain ?? "");

  const seen = new Set<string>();
  const links: MessageLink[] = [];
  for (const { url, label } of found) {
    if (seen.has(url)) continue;
    seen.add(url);
    links.push({
      url,
      label: label && label !== url ? label : getLinkDisplayText(url),
    });
  }
  return links;
}

/** The address as a reader would recognise it: no scheme, no trailing slash. */
export function getLinkDisplayText(url: string) {
  if (url.startsWith("mailto:")) {
    const address = url.slice("mailto:".length).split("?")[0];
    try {
      return decodeURIComponent(address);
    } catch {
      return address;
    }
  }
  return url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
}

function getHtmlLinks(html: string) {
  // A parsed document is inert: nothing in it loads or runs.
  const document = new DOMParser().parseFromString(html, "text/html");
  const links: MessageLink[] = [];
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
  );
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as Element;
      if (element.tagName !== "A" || !element.hasAttribute("href")) continue;
      const url = getSafeEmailLinkUrl(element.getAttribute("href")!.trim());
      if (url) links.push({ url, label: getAnchorLabel(element, url) });
      continue;
    }
    if (node.parentElement?.closest(NON_LINKABLE_ANCESTORS)) continue;
    links.push(...getTextLinks((node as Text).data));
  }
  return links;
}

function getTextLinks(text: string) {
  return linkifyPlainText(text).flatMap((segment) =>
    segment.type === "link"
      ? [{ url: segment.href, label: segment.text.trim() }]
      : [],
  );
}

function getAnchorLabel(anchor: Element, url: string) {
  const text = (anchor.textContent ?? "").replace(/\s+/g, " ").trim();
  if (text && text !== url) return text;
  const image = anchor.querySelector("img[alt]")?.getAttribute("alt")?.trim();
  return image || "";
}
