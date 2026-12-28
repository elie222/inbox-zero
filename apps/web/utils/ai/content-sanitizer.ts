import { load, type CheerioAPI } from "cheerio";
import { parse } from "postcss";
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
  rootSize = 16,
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
    const visibility = style
      ? inlineVisibility(style, zeroFont, rootSize)
      : zeroFont;
    if (visibility === "hidden") {
      $(child).remove();
      return;
    }

    // Require a readable size to restore hidden copy. Ordinary small print
    // outside a zero-sized wrapper should keep its previous behavior.
    const hidden =
      typeof visibility === "number"
        ? visibility === 0 || (zeroFont && visibility < 8)
        : visibility;
    if (hidden) {
      // html-to-text also emits attributes when link and image options are on.
      $(child).removeAttr("href").removeAttr("alt");
    }
    const nextRoot =
      child.name === "html" && typeof visibility === "number"
        ? visibility
        : rootSize;
    sanitizeNode($, $(child), hidden, nextRoot);
  });
}

const PIXELS_PER_UNIT: Record<string, number> = {
  px: 1,
  pt: 96 / 72,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
};

function inlineVisibility(style: string, inheritedZero: boolean, rootSize: number) {
  let size: number | boolean = inheritedZero;
  let important = false;
  let declarations: ReturnType<typeof parse>["nodes"];
  try {
    declarations = parse(style).nodes;
  } catch {
    // Never restore text from a malformed declaration list.
    return inheritedZero || /(?:display|visibility|font-size)\s*:/i.test(style)
      ? "hidden"
      : false;
  }

  for (const declaration of declarations) {
    if (declaration.type !== "decl") continue;
    const property = declaration.prop.toLowerCase();
    const value = declaration.value.trim().toLowerCase();
    if (property === "display" && value === "none") return "hidden";
    if (property === "visibility" && value === "hidden") return "hidden";
    if (property !== "font-size" || (important && !declaration.important)) continue;

    size = fontSize(value, inheritedZero, rootSize);
    important = Boolean(declaration.important);
  }

  return size;
}

function fontSize(value: string, inheritedZero: boolean, rootSize: number) {
  if (/^(initial|medium|large|x-large|xx-large|xxx-large)$/.test(value)) return 16;
  // Resolve only a single literal in calc(). Expressions and variables cannot
  // reliably establish visibility without a browser's computed styles.
  const literal = value.match(/^calc\(\s*([^()]+?)\s*\)$/)?.[1] ?? value;
  const match = literal.match(
    /^([+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?)([a-z%]*)$/,
  );
  if (!match) return inheritedZero;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return inheritedZero;
  if (amount === 0) return 0;
  const unit = match[2] ?? "";
  if (unit === "rem") return amount * rootSize;
  const factor = PIXELS_PER_UNIT[unit];
  return typeof factor === "number" ? amount * factor : inheritedZero;
}
