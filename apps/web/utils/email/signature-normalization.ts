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
const SIGNATURE_QUOTE_HEADER_SELECTOR = [
  QUOTE_HEADER_SELECTOR,
  '.WordSection1 div[style*="border-top" i]:has(p.MsoNormal:has(b):has(br))',
].join(", ");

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
  const signature = $(`${selector}, ${SIGNATURE_QUOTE_HEADER_SELECTOR}`)
    .filter((_index, element) => !$(element).closest("blockquote").length)
    .first();
  if (
    signature.is(SIGNATURE_QUOTE_HEADER_SELECTOR) ||
    signature.find(SIGNATURE_QUOTE_HEADER_SELECTOR).length
  ) {
    return "";
  }

  // Plain blockquotes can style a signature. A separate signature marker
  // inside the quote identifies quoted mail instead.
  signature
    .find("blockquote")
    .filter(
      (_index, element) =>
        $(element).is(selector) || $(element).find(selector).length > 0,
    )
    .remove();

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
