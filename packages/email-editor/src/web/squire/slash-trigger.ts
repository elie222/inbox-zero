export type SlashTriggerCharacter = "/" | ";";

export type SlashTriggerMatch = {
  character: SlashTriggerCharacter;
  query: string;
  range: Range;
};

/** Characters that open the snippet picker at the start of a word. */
export const SNIPPET_TRIGGER_CHARACTERS: readonly SlashTriggerCharacter[] = [
  "/",
  ";",
];

// "/" takes anything up to whitespace, as it always has. ";" only takes the
// characters a snippet shortcut can hold, so ";)" and ";-)" stay plain text.
const QUERY_PATTERNS: Record<SlashTriggerCharacter, string> = {
  "/": "[^\\s\\u00a0/]*",
  ";": "[A-Za-z0-9-]*",
};

/**
 * Finds a "/query" or ";query" typed right before a collapsed caret, where the
 * trigger character starts a line or follows whitespace.
 */
export function findSlashTrigger(
  range: Range,
  characters: readonly SlashTriggerCharacter[] = SNIPPET_TRIGGER_CHARACTERS,
): SlashTriggerMatch | null {
  if (!range.collapsed) return null;
  const node = range.startContainer;
  if (node.nodeType !== Node.TEXT_NODE) return null;

  const text = (node as Text).data.slice(0, range.startOffset);
  for (const character of characters) {
    const pattern = new RegExp(
      `(?:^|[\\s\\u00a0])${escapeRegExp(character)}(${QUERY_PATTERNS[character]})$`,
      "u",
    );
    const match = pattern.exec(text);
    if (!match) continue;

    const triggerOffset = text.length - match[1].length - 1;
    if (triggerOffset === 0 && !startsLine(node)) continue;

    const triggerRange = document.createRange();
    triggerRange.setStart(node, triggerOffset);
    triggerRange.setEnd(node, range.startOffset);
    return { character, query: match[1], range: triggerRange };
  }
  return null;
}

/** True when nothing but whitespace or a line break comes before the node. */
export function startsLine(node: Node): boolean {
  const previous = node.previousSibling;
  if (previous) {
    if (previous.nodeName === "BR") return true;
    return /[\s\u00a0]$/u.test(previous.textContent ?? "");
  }
  const parent = node.parentElement;
  if (!parent || isBlock(parent)) return true;
  return startsLine(parent);
}

function isBlock(element: Element) {
  return /^(?:BLOCKQUOTE|DIV|H[1-6]|LI|P|PRE|TD|TH)$/u.test(element.nodeName);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}
