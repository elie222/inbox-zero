import { load, type CheerioAPI } from "cheerio";
import {
  QUOTE_CONTAINER_SELECTOR,
  QUOTE_HEADER_SELECTOR,
} from "./quote-selectors";
import type { ParsedMessage } from "@/utils/types";

const SIGNATURE_SELECTORS = [
  ".gmail_signature",
  ".gmail_signature_prefix",
  "[data-smartmail='gmail_signature']",
  "[id^='Signature']",
  "[id^='signature']",
];

// Cheerio lacks browser CSS normalization. Treat a Word divider with
// formatted header fields as a quote even when the exact CSS varies.
const OUTLOOK_DIVIDER_SELECTOR = '.WordSection1 div[style*="border-top" i]';

const PLAIN_TEXT_SIGNATURE_DELIMITER = /\r?\n-- ?\r?\n/;

export function stripProviderSignatureHtml(html: string): string {
  if (!html) return html;

  const $ = load(html, null, looksLikeHtmlDocument(html));
  const signatureElements = $(SIGNATURE_SELECTORS.join(", "));

  if (signatureElements.length === 0) return html;

  signatureElements.each((_index, element) => {
    const $element = $(element);
    removeAdjacentBreaks($, $element);
    $element.remove();
  });

  return $.root().html() ?? html;
}

export function getProviderSignatureHtml(html: string): string {
  if (!html) return "";

  const $ = load(html, null, looksLikeHtmlDocument(html));
  const selector = SIGNATURE_SELECTORS.join(", ");

  return $(selector)
    .filter((_index, element) => $(element).parents(selector).length === 0)
    .toArray()
    .map((element) => $.html(element))
    .join("");
}

// The sender's own signature: quoted messages below it carry other people's.
export function getOwnSignatureHtml(html: string): string {
  if (!html) return "";

  const $ = load(html, null, looksLikeHtmlDocument(html));
  const selector = SIGNATURE_SELECTORS.filter(
    (item) => item !== ".gmail_signature_prefix",
  ).join(", ");
  $(`.gmail_quote, ${QUOTE_CONTAINER_SELECTOR}`).remove();

  // Outlook's WordSection1 ancestor can be outside the signature wrapper.
  const desktopHeaders = $.root()
    .find(OUTLOOK_DIVIDER_SELECTOR)
    .filter((_index, divider) => {
      const block = $(divider);
      const paragraphs = block.find("p.MsoNormal");
      // Later paragraphs of a bordered signature may contain contact fields.
      // A separate divider can start with spacing, even inside that signature.
      const isSignature = block.is(selector);
      const candidates = isSignature ? paragraphs.first() : paragraphs;
      return candidates.toArray().some((element) => {
        const paragraph = $(element);
        const labels = paragraph.find("b");
        const breaks = paragraph.find("br").length;
        if (!labels.length || !breaks) return false;
        if (labels.length >= 2) return true;
        if (isSignature) return false;

        // Word can wrap a label across lines or put its separator just
        // outside the bold run. A later contact detail alone isn't a header.
        const label = labels.text();
        const text = paragraph.text().trimStart();
        if (/[:：]/.test(label)) return true;
        if (
          text.startsWith(label) &&
          /^\s*[:：]/.test(text.slice(label.length))
        )
          return true;

        // A standard Outlook divider can split the sender and date fields
        // across several lines with only the sender label in bold.
        if (breaks < 2 || !/[:：]/.test(text)) return false;
        const border = block
          .css("border-top")
          ?.replace(/\s+/g, "")
          .toLowerCase();
        return Boolean(
          border?.includes("#e1e1e1") || border?.includes("rgb(225,225,225)"),
        );
      });
    });
  const headers = $.root().find(QUOTE_HEADER_SELECTOR).add(desktopHeaders);
  const signature = $.root()
    .find(`${selector}, blockquote`)
    .add(headers)
    .first();
  if (!signature.length || signature.is("blockquote") || signature.is(headers))
    return "";

  // A plain blockquote can style the signature. Walk up from nested markers
  // once per ancestor to remove only quotes containing a separate signature.
  const root = signature.get(0);
  const visited = new Set<object>();
  signature
    .find(selector)
    .add(signature.find(headers))
    .each((_index, marker) => {
      let node: typeof marker | null = marker;
      while (node && node !== root && !visited.has(node)) {
        visited.add(node);
        const parent: typeof marker.parent = node.parent;
        if (node.name === "blockquote") $(node).remove();
        node = parent?.type === "tag" ? parent : null;
      }
    });

  // A reply header can share a wrapper with the sender's signature.
  const header = signature.find(headers).first();
  let current = header;
  while (current.length && !current.is(signature)) {
    const parent = current.parent();
    const siblings = parent.contents();
    siblings.slice(siblings.index(current) + 1).remove();
    if (current.is(header) || !current.contents().length) current.remove();
    current = parent;
  }

  return signature.html()?.trim() ?? "";
}

export function stripPlainTextSignature(text: string): string {
  const delimiterMatch = text.search(PLAIN_TEXT_SIGNATURE_DELIMITER);
  if (delimiterMatch === -1) return text;

  return text.slice(0, delimiterMatch).trimEnd();
}

export function stripProviderSignatureFromParsedMessage(
  message: ParsedMessage,
): ParsedMessage {
  if (message.textHtml) {
    return {
      ...message,
      textHtml: stripProviderSignatureHtml(message.textHtml),
    };
  }
  if (message.textPlain) {
    return {
      ...message,
      textPlain: stripPlainTextSignature(message.textPlain),
    };
  }
  return message;
}

// Walks raw sibling nodes: cheerio's prev()/next() skip text nodes, which
// would reach past the body text and remove its line breaks.
function removeAdjacentBreaks($: CheerioAPI, element: ReturnType<CheerioAPI>) {
  const node = element.get(0);

  let previous = node?.prev;
  while (previous && isBreakOrEmptyText($(previous))) {
    const current = previous;
    previous = current.prev;
    $(current).remove();
  }

  let next = node?.next;
  while (next && isBreakOrEmptyText($(next))) {
    const current = next;
    next = current.next;
    $(current).remove();
  }
}

function isBreakOrEmptyText(element: ReturnType<CheerioAPI>) {
  if (!element.length) return false;

  const node = element.get(0);
  if (!node) return false;

  if (node.type === "tag") {
    return node.name.toLowerCase() === "br";
  }

  if (node.type === "text") {
    return !node.data.trim();
  }

  return false;
}

function looksLikeHtmlDocument(html: string) {
  return /<!doctype|<html[\s>]|<head[\s>]|<body[\s>]/i.test(html);
}
