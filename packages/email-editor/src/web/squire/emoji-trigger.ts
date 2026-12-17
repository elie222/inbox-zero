import { startsLine } from "./slash-trigger";

export type EmojiTriggerMatch = {
  /** The name typed after the colon, without the colon. */
  query: string;
  /** Covers the colon and the name, so a pick replaces both. */
  range: Range;
  /** Set when the name was closed with a second colon (":smile:"). */
  closed: boolean;
};

// A colon starts a trigger only at a line start or after whitespace or an
// opening bracket, and needs two letters after it. "10:30", "Re:ab" and ":)"
// stay plain text.
const OPEN_PATTERN = /(?:^|[\s\u00a0(])(:([A-Za-z]{2}[A-Za-z0-9_+-]*))$/u;
const CLOSED_PATTERN = /(?:^|[\s\u00a0(])(:([A-Za-z]{2}[A-Za-z0-9_+-]*):)$/u;

/** Finds a ":name" (or a finished ":name:") typed right before the caret. */
export function findEmojiTrigger(range: Range): EmojiTriggerMatch | null {
  if (!range.collapsed) return null;
  const node = range.startContainer;
  if (node.nodeType !== Node.TEXT_NODE) return null;

  const text = (node as Text).data.slice(0, range.startOffset);
  const closedMatch = CLOSED_PATTERN.exec(text);
  const match = closedMatch ?? OPEN_PATTERN.exec(text);
  if (!match) return null;

  const start = text.length - match[1].length;
  if (start === 0 && !startsLine(node)) return null;

  const triggerRange = document.createRange();
  triggerRange.setStart(node, start);
  triggerRange.setEnd(node, range.startOffset);
  return { closed: Boolean(closedMatch), query: match[2], range: triggerRange };
}
