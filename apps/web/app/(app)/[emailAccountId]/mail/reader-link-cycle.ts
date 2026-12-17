import * as chrono from "chrono-node";
import { getSafeEmailLinkUrl } from "@inboxzero/mail-ui/safe-link-url";

// Superhuman's "Cycle through links & dates": with a conversation open, Tab
// and Shift+Tab move a highlight through the links and dates in the focused
// message. Bodies render in same-origin iframes, so the highlight is drawn in
// the frame's own document and nothing there takes focus: keys stay with the
// mail screen, which opens the link or offers a reminder for the date.

export const DEFAULT_REMINDER_HOUR = 9;

const HIGHLIGHT_ATTRIBUTE = "data-reader-cycle-active";
const HIGHLIGHT_STYLE =
  "outline: 2px solid #3b82f6; outline-offset: 2px; border-radius: 3px; background-color: rgba(59, 130, 246, 0.18);";
// Quoted history and hidden content are not part of what the message says.
const SKIPPED_CONTAINERS =
  "blockquote, .gmail_quote, script, style, head, title, [hidden], [aria-hidden='true']";
const DATE_HINT =
  /\d|today|tomorrow|tonight|week|month|morning|afternoon|evening|noon|mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|heute|morgen|uhr/i;

export type FoundDate = {
  index: number;
  text: string;
  date: Date;
  /** The text named a time of day; otherwise the date defaults to the morning. */
  hasTime: boolean;
};

export type CycleItem =
  | { kind: "link"; element: HTMLAnchorElement; url: string; text: string }
  | {
      kind: "date";
      node: Text;
      index: number;
      text: string;
      date: Date;
      hasTime: boolean;
    };

type ChronoParser = {
  parse: typeof chrono.parse;
};

type ChronoResult = ReturnType<typeof chrono.parse>[number];

/**
 * Parsers for the given languages in the user's order of preference, with
 * English always included. The first parser wins a tie on the same words, so
 * "1.2.2026" reads as 1 February for a German reader and 2 January for an
 * American one.
 */
export function getDateParsers(
  languages?: string | readonly string[],
): ChronoParser[] {
  const parsers: ChronoParser[] = [];
  const list = typeof languages === "string" ? [languages] : (languages ?? []);
  for (const language of list) {
    const code = language.toLowerCase().split("-")[0];
    const parser =
      code === "en"
        ? chrono
        : code
          ? (chrono as unknown as Record<string, ChronoParser | undefined>)[
              code
            ]
          : undefined;
    if (
      parser &&
      typeof parser.parse === "function" &&
      !parsers.includes(parser)
    )
      parsers.push(parser);
  }
  if (!parsers.includes(chrono)) parsers.push(chrono);
  return parsers;
}

/** The parsers for the languages the browser asks for. */
export function getBrowserDateParsers(): ChronoParser[] {
  if (typeof navigator === "undefined") return getDateParsers();
  return getDateParsers(
    navigator.languages?.length ? navigator.languages : navigator.language,
  );
}

const NUMBERS_ONLY = /^[\d\s.,:/-]+$/;
// 17.12.2026, 12/20/2026, 20-12-26 and 2026-12-20, one separator throughout.
const NUMERIC_DATE =
  /^(?:\d{1,2}([./-])\d{1,2}\1(?:\d{4}|\d{2})|\d{4}([./-])\d{1,2}\2\d{1,2})$/;

/**
 * Bare numbers, versions and phone numbers are not dates. A numeric match
 * counts only when it is written as a full date and chrono read a certain
 * day, month and year from it.
 */
function isDateText(result: ChronoResult): boolean {
  const matched = result.text.trim();
  if (matched.length < 3) return false;
  if (!NUMBERS_ONLY.test(matched)) return true;
  return (
    NUMERIC_DATE.test(matched) &&
    result.start.isCertain("day") &&
    result.start.isCertain("month") &&
    result.start.isCertain("year")
  );
}

export function findDatesInText(
  text: string,
  referenceDate: Date,
  parsers: ChronoParser[] = getBrowserDateParsers(),
): FoundDate[] {
  // A cheap skip for text with no date words. It knows English and German
  // only, so other languages are always parsed.
  const onlyKnownWords = parsers.every(
    (parser) => parser === chrono || parser === chrono.de,
  );
  if (onlyKnownWords && !DATE_HINT.test(text)) return [];
  // Where parsers read overlapping words, the longer reading wins ("19.12.2026
  // um 10 Uhr" over "19.12.2026"); on a tie the preferred language does.
  const candidates = parsers.flatMap((parser, rank) =>
    parser
      .parse(text, referenceDate, { forwardDate: true })
      .filter(isDateText)
      .map((result) => ({ result, rank })),
  );
  candidates.sort(
    (a, b) => b.result.text.length - a.result.text.length || a.rank - b.rank,
  );
  const found: FoundDate[] = [];
  for (const { result } of candidates) {
    const end = result.index + result.text.length;
    if (
      found.some(
        (item) =>
          result.index < item.index + item.text.length && end > item.index,
      )
    )
      continue;
    const hasTime = result.start.isCertain("hour");
    const date = result.start.date();
    if (!hasTime) date.setHours(DEFAULT_REMINDER_HOUR, 0, 0, 0);
    found.push({ index: result.index, text: result.text, date, hasTime });
  }
  return found.sort((a, b) => a.index - b.index);
}

/** The message Tab works in: the selected one, else the newest shown. */
export function getFocusedMessageElement(reader: ParentNode) {
  const messages = [
    ...reader.querySelectorAll<HTMLElement>("[data-thread-message-id]"),
  ];
  return (
    messages.find((message) => message.dataset.selected === "true") ??
    messages.findLast((message) => getBodyRoots(message).length > 0) ??
    null
  );
}

/** The documents or elements holding a message's own text. */
export function getBodyRoots(message: Element): Element[] {
  const roots: Element[] = [];
  for (const frame of message.querySelectorAll<HTMLIFrameElement>("iframe")) {
    if (frame.getAttribute("aria-hidden") === "true") continue;
    const body = safeFrameBody(frame);
    if (body) roots.push(body);
  }
  for (const pre of message.querySelectorAll("pre")) roots.push(pre);
  return roots;
}

export function collectCycleItems(
  roots: Element[],
  referenceDate: Date,
  parsers: ChronoParser[] = getBrowserDateParsers(),
): CycleItem[] {
  const items: CycleItem[] = [];
  for (const root of roots) {
    const document = root.ownerDocument;
    const walker = document.createTreeWalker(
      root,
      // 1 | 4: elements and text, without relying on the frame's NodeFilter.
      0x1 | 0x4,
    );
    let node: Node | null = walker.currentNode;
    while (node) {
      if (node.nodeType === 1) {
        const element = node as Element;
        if (element !== root && element.matches(SKIPPED_CONTAINERS)) {
          node = nextOutside(walker, element);
          continue;
        }
        if (element.tagName === "A") {
          const anchor = element as HTMLAnchorElement;
          const url = getSafeEmailLinkUrl(anchor.getAttribute("href") ?? "");
          if (url && isShown(anchor))
            items.push({
              kind: "link",
              element: anchor,
              url,
              text: anchor.textContent?.trim() || url,
            });
          // A link's own text is the link, not a date.
          node = nextOutside(walker, element);
          continue;
        }
      } else if (node.nodeType === 3) {
        const text = node as Text;
        for (const found of findDatesInText(
          text.data,
          referenceDate,
          parsers,
        )) {
          items.push({ kind: "date", node: text, ...found });
        }
      }
      node = walker.nextNode();
    }
  }
  return items;
}

/**
 * Keeps the highlighted item between presses. Each press re-reads the message,
 * so a body that changed (images loaded, translation shown) is still right.
 */
export class ReaderLinkCycle {
  private active: {
    item: CycleItem;
    index: number;
    messageId: string | undefined;
    marker: Element;
    undo: () => void;
  } | null = null;

  current(): CycleItem | null {
    return this.active?.item ?? null;
  }

  move(
    reader: ParentNode,
    step: 1 | -1,
    options: { referenceDate?: Date; parsers?: ChronoParser[] } = {},
  ): CycleItem | null {
    const message = getFocusedMessageElement(reader);
    const previous = this.active;
    // Unhighlighting restores the text exactly, so the items read back in the
    // same order and the previous position still identifies the item.
    this.clear();
    if (!message) return null;
    const referenceDate =
      options.referenceDate ?? getMessageDate(message) ?? new Date();
    const items = collectCycleItems(
      getBodyRoots(message),
      referenceDate,
      options.parsers,
    );
    if (!items.length) return null;
    const messageId = message.dataset.threadMessageId;
    const currentIndex =
      previous && previous.messageId === messageId ? previous.index : -1;
    let index: number;
    if (currentIndex === -1) index = step === 1 ? 0 : items.length - 1;
    else index = (currentIndex + step + items.length) % items.length;
    const item = items[index];
    this.active = { ...highlight(item), index, messageId };
    this.active.marker.scrollIntoView?.({ block: "center", inline: "nearest" });
    return item;
  }

  clear() {
    this.active?.undo();
    this.active = null;
  }
}

function highlight(item: CycleItem) {
  if (item.kind === "link") {
    const element = item.element;
    const previousStyle = element.getAttribute("style");
    element.setAttribute(HIGHLIGHT_ATTRIBUTE, "");
    element.setAttribute("style", `${previousStyle ?? ""};${HIGHLIGHT_STYLE}`);
    return {
      item,
      marker: element as Element,
      undo: () => {
        element.removeAttribute(HIGHLIGHT_ATTRIBUTE);
        if (previousStyle === null) element.removeAttribute("style");
        else element.setAttribute("style", previousStyle);
      },
    };
  }
  // A date is part of a text node: wrap just its words while highlighted.
  const document = item.node.ownerDocument;
  const range = document.createRange();
  range.setStart(item.node, item.index);
  range.setEnd(item.node, item.index + item.text.length);
  const mark = document.createElement("span");
  mark.setAttribute(HIGHLIGHT_ATTRIBUTE, "");
  mark.setAttribute("style", HIGHLIGHT_STYLE);
  range.surroundContents(mark);
  return {
    item,
    marker: mark as Element,
    undo: () => {
      const parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    },
  };
}

function nextOutside(walker: TreeWalker, element: Element): Node | null {
  let current: Node | null = element;
  while (current) {
    walker.currentNode = current;
    const sibling = walker.nextSibling();
    if (sibling) return sibling;
    current = walker.parentNode();
    if (!current || current === walker.root) return null;
  }
  return null;
}

function isShown(element: Element) {
  return Boolean(element.textContent?.trim() || element.querySelector("img"));
}

function safeFrameBody(frame: HTMLIFrameElement): Element | null {
  try {
    return frame.contentDocument?.body ?? null;
  } catch {
    return null;
  }
}

function getMessageDate(message: HTMLElement) {
  const value = message.dataset.messageDate;
  if (!value) return null;
  const date = new Date(Number.isNaN(Number(value)) ? value : Number(value));
  return Number.isNaN(date.getTime()) ? null : date;
}
