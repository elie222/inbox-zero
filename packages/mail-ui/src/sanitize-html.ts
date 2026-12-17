import DOMPurify from "dompurify";
import { linkifyHtml } from "./linkify";

export function sanitizeMailHtml(html: string) {
  const root = DOMPurify.sanitize(stripNestedDocumentShells(html), {
    USE_PROFILES: { html: true },
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
  });
  if (!root) return "";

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

const OUTER_SHELL_TAG_NAMES = new Set(["html", "head", "body"]);

/**
 * Strips full-document shell tags (`<!doctype>`, `<html>`, `<head>...</head>`,
 * `<body>`) while leaving comments, quoted attribute values, and non-head
 * `<style>` blocks intact.
 */
export function stripDocumentShellTags(html: string) {
  let result = "";
  let index = 0;
  let noMoreHeadClose = false;
  let noMoreStyleClose = false;

  while (index < html.length) {
    const tagStart = html.indexOf("<", index);
    if (tagStart === -1) {
      result += html.slice(index);
      break;
    }

    result += html.slice(index, tagStart);

    if (html.startsWith("<!--", tagStart)) {
      const commentEnd = findHtmlCommentEnd(html, tagStart);
      if (commentEnd === -1) {
        result += html.slice(tagStart);
        break;
      }
      result += html.slice(tagStart, commentEnd);
      index = commentEnd;
      continue;
    }

    const tagEnd = findHtmlTagEnd(html, tagStart + 1);
    if (tagEnd === -1) {
      result += html.slice(tagStart);
      break;
    }

    const token = parseTagName(html, tagStart + 1, tagEnd);
    if (!token) {
      result += html.slice(tagStart, tagEnd + 1);
      index = tagEnd + 1;
      continue;
    }

    if (token.name === "!doctype") {
      index = tagEnd + 1;
      continue;
    }

    if (!token.closing && token.name === "head") {
      const closeIndex = noMoreHeadClose
        ? -1
        : findClosingTagEnd(html, "head", tagEnd + 1);
      if (closeIndex === -1) {
        noMoreHeadClose = true;
        index = tagEnd + 1;
      } else {
        index = closeIndex;
      }
      continue;
    }

    if (!token.closing && token.name === "style") {
      const closeIndex = noMoreStyleClose
        ? -1
        : findClosingTagEnd(html, "style", tagEnd + 1);
      if (closeIndex === -1) {
        noMoreStyleClose = true;
        result += html.slice(tagStart);
        break;
      }
      result += html.slice(tagStart, closeIndex);
      index = closeIndex;
      continue;
    }

    if (OUTER_SHELL_TAG_NAMES.has(token.name)) {
      index = tagEnd + 1;
      continue;
    }

    result += html.slice(tagStart, tagEnd + 1);
    index = tagEnd + 1;
  }

  return result;
}

// Quoted replies sometimes embed a full HTML document inside a <blockquote>.
// HTML5 merges nested <html>/<body> attributes onto the root document, letting
// a quoted message's inline styles and <head> stylesheets bleed onto the reply.
function stripNestedDocumentShells(html: string) {
  const outerBodyContentStart = findOuterBodyContentStart(html);
  if (outerBodyContentStart === -1) {
    return stripDocumentShellTags(html);
  }
  return (
    html.slice(0, outerBodyContentStart) +
    stripDocumentShellTags(html.slice(outerBodyContentStart))
  );
}

// Returns the index where outer body content begins when the input starts with
// a document shell (`<html>`, `<head>`, or `<body>`), or -1 for fragments.
function findOuterBodyContentStart(html: string) {
  let index = 0;
  let sawOuterShell = false;

  while (index < html.length) {
    index = skipWhitespace(html, index);
    if (index >= html.length) return -1;

    if (html.startsWith("<!--", index)) {
      const commentEnd = findHtmlCommentEnd(html, index);
      if (commentEnd === -1) return -1;
      index = commentEnd;
      continue;
    }

    if (html.startsWith("<?", index)) {
      const instructionEnd = html.indexOf("?>", index + 2);
      if (instructionEnd === -1) return -1;
      index = instructionEnd + 2;
      continue;
    }

    if (html[index] !== "<") return sawOuterShell ? index : -1;

    const tagEnd = findHtmlTagEnd(html, index + 1);
    if (tagEnd === -1) return -1;

    const token = parseTagName(html, index + 1, tagEnd);
    if (!token) return sawOuterShell ? index : -1;

    if (token.name === "!doctype") {
      index = tagEnd + 1;
      continue;
    }

    if (!token.closing && token.name === "html") {
      sawOuterShell = true;
      index = tagEnd + 1;
      continue;
    }

    if (!token.closing && token.name === "head") {
      sawOuterShell = true;
      const closeIndex = findClosingTagEnd(html, "head", tagEnd + 1);
      if (closeIndex === -1) return -1;
      index = closeIndex;
      continue;
    }

    if (!token.closing && token.name === "body") {
      return tagEnd + 1;
    }

    return sawOuterShell ? index : -1;
  }

  return -1;
}

function skipWhitespace(html: string, start: number) {
  let index = start;
  while (index < html.length && html.charCodeAt(index) <= 32) index += 1;
  return index;
}

// HTML5 closes comments on `-->`, `--!>`, and abrupt `<!-->` / `<!--->`.
function findHtmlCommentEnd(html: string, start: number) {
  const afterOpen = start + 4;
  if (html[afterOpen] === ">") return afterOpen + 1;
  if (html.startsWith("->", afterOpen)) return afterOpen + 2;
  for (let index = afterOpen; index < html.length; index += 1) {
    if (html[index] !== "-") continue;
    if (html.startsWith("-->", index)) return index + 3;
    if (html.startsWith("--!>", index)) return index + 4;
  }
  return -1;
}

// In HTML5, quotes only delimit an attribute value immediately after `=`
// (and optional whitespace), not inside an unquoted attribute value.
function findHtmlTagEnd(html: string, start: number) {
  let quote = "";
  let expectValue = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === ">") return index;
    if (char === "=") {
      expectValue = true;
      continue;
    }
    if (html.charCodeAt(index) <= 32) continue;
    if (expectValue) {
      if (char === '"' || char === "'") quote = char;
      expectValue = false;
    }
  }
  return -1;
}

function parseTagName(html: string, start: number, tagEnd: number) {
  let index = start;
  let closing = false;
  if (html[index] === "/") {
    closing = true;
    index += 1;
  }
  const nameStart = index;
  while (index < tagEnd) {
    const code = html.charCodeAt(index);
    const isNameChar =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 33 || // !
      code === 45; // -
    if (!isNameChar) break;
    index += 1;
  }
  if (index === nameStart) return null;
  if (index < tagEnd && html.charCodeAt(index) > 32 && html[index] !== "/") {
    return null;
  }
  return {
    closing,
    name: html.slice(nameStart, index).toLowerCase(),
  };
}

// Compares ASCII letters directly against `html` so non-ASCII case folds
// (such as `İ` expanding to two code units) cannot shift string indices.
function findClosingTagEnd(html: string, tagName: string, start: number) {
  let searchFrom = start;
  while (searchFrom < html.length) {
    const match = html.indexOf("</", searchFrom);
    if (match === -1) return -1;
    const nameStart = match + 2;
    const afterName = nameStart + tagName.length;
    if (
      afterName <= html.length &&
      matchesAsciiLower(html, nameStart, tagName)
    ) {
      const nextChar = html[afterName];
      if (
        nextChar === ">" ||
        nextChar === "/" ||
        (nextChar !== undefined && nextChar.charCodeAt(0) <= 32)
      ) {
        const closeEnd = html.indexOf(">", afterName);
        return closeEnd === -1 ? -1 : closeEnd + 1;
      }
    }
    searchFrom = nameStart;
  }
  return -1;
}

function matchesAsciiLower(html: string, start: number, lowerTag: string) {
  for (let i = 0; i < lowerTag.length; i += 1) {
    let code = html.charCodeAt(start + i);
    if (code >= 65 && code <= 90) code += 32;
    if (code !== lowerTag.charCodeAt(i)) return false;
  }
  return true;
}
