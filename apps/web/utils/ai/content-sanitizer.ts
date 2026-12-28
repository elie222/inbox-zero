import { load, type CheerioAPI } from "cheerio";
import { emailToContent, type EmailToContentOptions } from "@/utils/mail";
import type { ParsedMessage } from "@/utils/types";

const DOCUMENT_PATTERN = /<!doctype|<html[\s>]|<head[\s>]|<body[\s>]/i;
type SanitizableNode = ReturnType<CheerioAPI> | ReturnType<CheerioAPI["root"]>;

function stripHiddenText(text: string): string {
  let result = text.replace(/\u200B|\u200C|\u200D|\u2060|\uFEFF/g, "");
  result = result.replace(/[\u202A-\u202E\u2066-\u2069]/g, "");
  return result;
}

function stripHiddenHtml(html: string): string {
  const normalizedHtml = stripHiddenText(html);
  const isDocument = DOCUMENT_PATTERN.test(normalizedHtml);
  const $ = load(normalizedHtml, null, isDocument);

  sanitizeNode($, $.root());

  return isDocument ? $.html() : ($.root().html() ?? normalizedHtml);
}

function sanitizeForAI(input: { textPlain?: string; textHtml?: string }): {
  textPlain?: string;
  textHtml?: string;
} {
  return {
    textPlain: input.textPlain
      ? stripHiddenText(input.textPlain)
      : input.textPlain,
    textHtml: input.textHtml ? stripHiddenHtml(input.textHtml) : input.textHtml,
  };
}

export function emailToContentForAI(
  email: Pick<ParsedMessage, "textHtml" | "textPlain" | "snippet">,
  contentOptions?: EmailToContentOptions,
) {
  const sanitizedContent = sanitizeForAI({
    textPlain: email.textPlain,
    textHtml: email.textHtml,
  });

  return emailToContent(
    {
      ...email,
      ...sanitizedContent,
      snippet: email.snippet ? stripHiddenText(email.snippet) : email.snippet,
    },
    contentOptions,
  );
}

function sanitizeNode(
  $: CheerioAPI,
  node: SanitizableNode,
  zeroFont = false,
) {
  node.contents().each((_index, child) => {
    if (child.type === "comment") {
      $(child).remove();
      return;
    }

    if (child.type === "text") {
      if (zeroFont) $(child).remove();
      else child.data = stripHiddenText(child.data);
      return;
    }

    if (child.type !== "tag") return;

    const style = $(child).attr("style");
    const visibility = style ? inlineVisibility(style, zeroFont) : zeroFont;
    if (visibility === "hidden") {
      $(child).remove();
      return;
    }

    sanitizeNode($, $(child), visibility);
  });
}

function inlineVisibility(style: string, inheritedZero: boolean) {
  let zeroFont = inheritedZero;
  let important = false;
  const declarations = style
    .split(";")
    .map((declaration) => declaration.trim())
    .filter(Boolean);

  for (const declaration of declarations) {
    const separatorIndex = declaration.indexOf(":");
    if (separatorIndex === -1) continue;

    const property = declaration.slice(0, separatorIndex).trim().toLowerCase();
    const value = declaration
      .slice(separatorIndex + 1)
      .trim()
      .toLowerCase();
    const normalizedValue = normalizeStyleValue(value);

    if (property === "display" && normalizedValue === "none") return "hidden";
    if (property === "visibility" && normalizedValue === "hidden") return "hidden";
    if (property !== "font-size") continue;

    // Newsletter columns often reset a zero-sized wrapper with an absolute
    // size. Percentages and em still resolve against the parent's zero.
    const isImportant = /!important\s*$/.test(value);
    if (important && !isImportant) continue;
    const size = value.replace(/\s*!important\s*$/, "");
    if (isZeroLength(normalizedValue)) zeroFont = true;
    else if (/^(?:\d*\.)?\d+(?:px|pt|pc|in|cm|mm|q|rem)$/.test(size))
      zeroFont = false;
    else if (/^(?:\d*\.)?\d+(?:em|%)$|^(?:inherit|unset)$/.test(size))
      zeroFont = inheritedZero;
    else continue;
    important = isImportant;
  }

  return zeroFont;
}

function normalizeStyleValue(value: string) {
  return value
    .replace(/\s*!important\s*$/i, "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .split(/\s+/, 1)[0]
    .toLowerCase();
}

function isZeroLength(value: string) {
  return /^(?:0+|0*\.0+)(?:[a-z%]+)?$/.test(value);
}
