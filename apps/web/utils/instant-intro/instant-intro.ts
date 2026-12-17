import { splitRecipientList } from "@/utils/email";
import { mergeAndDedupeRecipients } from "@/utils/email/reply-all";
import {
  expandSnippetContent,
  snippetVariablesFromRecipient,
} from "@/utils/snippets/expand-snippet";
import { escapeHtml } from "@/utils/string";

// Instant Intro (Superhuman's Cmd+Shift+I): when someone introduces the user,
// the reply thanks the introducer, moves them to Bcc and moves the people
// introduced up to To. The thank-you line is a per-account template.

export const DEFAULT_INSTANT_INTRO_TEXT = "Thanks {first_name} (moved to bcc)";
export const INSTANT_INTRO_MAX_LENGTH = 300;

/** What is stored: null for the default, so changing the default reaches everyone who kept it. */
export function normalizeInstantIntroText(
  text: string | null | undefined,
): string | null {
  const trimmed = text?.trim() ?? "";
  if (!trimmed || trimmed === DEFAULT_INSTANT_INTRO_TEXT) return null;
  return trimmed.slice(0, INSTANT_INTRO_MAX_LENGTH);
}

export function resolveInstantIntroText(stored: string | null | undefined) {
  return stored?.trim() || DEFAULT_INSTANT_INTRO_TEXT;
}

/**
 * The thank-you line for the people moving to Bcc. With several introducers
 * the name variables list them all ("Ann and Ben"). A variable with no value
 * is dropped rather than left as "{first_name}".
 */
export function renderInstantIntro(
  template: string | null | undefined,
  introducers: string,
): string {
  const people = splitRecipientList(introducers).map((recipient) =>
    snippetVariablesFromRecipient(recipient),
  );
  const list = (values: (string | undefined)[]) =>
    joinNames(values.filter((value): value is string => Boolean(value)));
  const text = expandSnippetContent(resolveInstantIntroText(template), {
    email: list(people.map((person) => person.email)),
    firstName: list(people.map((person) => person.firstName)),
    lastName: list(people.map((person) => person.lastName)),
    name: list(people.map((person) => person.name ?? person.firstName)),
  });
  return text
    .replace(/\{[A-Za-z][A-Za-z0-9_ -]{0,39}\}/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.!?)])/g, "$1")
    .replace(/\(\s*/g, "(")
    .trim();
}

/** The line as editor HTML, with a blank line between it and the reply. */
export function instantIntroHtml(line: string): string {
  return `<div>${escapeHtml(line)}</div><div><br></div>`;
}

/** Whether the message still opens with the thank-you line. */
export function messageStartsWithIntro(html: string, line: string): boolean {
  const text = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:div|p|li|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;|\u00a0/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  const firstLine = text
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean);
  return firstLine === line.trim();
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export type IntroRecipients = { to: string; cc: string; bcc: string };

/** What one Cmd+Shift+I changed, so undo and redo can follow it. */
export type InstantIntroChange = {
  line: string;
  before: IntroRecipients;
  after: IntroRecipients;
  applied: boolean;
};

/**
 * The introducers (To) leave for Bcc and the people introduced (Cc) move up
 * to To. Null when there is nobody in To to thank.
 */
export function planInstantIntro(
  recipients: IntroRecipients,
  template: string | null | undefined,
): InstantIntroChange | null {
  if (!recipients.to.trim()) return null;
  return {
    line: renderInstantIntro(template, recipients.to),
    before: recipients,
    after: {
      to: recipients.cc,
      cc: "",
      bcc: mergeAndDedupeRecipients(
        splitRecipientList(recipients.bcc),
        recipients.to,
      ).join(","),
    },
    applied: true,
  };
}

/**
 * After an edit that was not undo or redo: the line's state follows the
 * message and the recipients stay as they are. A line deleted or reworded by
 * hand then counts as gone, so undoing some later edit does not move the
 * recipients back; only an undo that brings the line back and then steps
 * past Instant Intro does.
 */
export function syncInstantIntroAfterEdit(
  change: InstantIntroChange,
  leadingHtml: string,
): InstantIntroChange {
  const present = messageStartsWithIntro(leadingHtml, change.line);
  return present === change.applied ? change : { ...change, applied: present };
}

/**
 * Z from the Instant Intro toast: the recipients go back unless the user
 * changed them by hand since. Null when there is nothing left to undo.
 */
export function undoInstantIntro(
  change: InstantIntroChange,
  current: IntroRecipients,
): { change: InstantIntroChange; recipients?: IntroRecipients } | null {
  if (!change.applied) return null;
  return {
    change: { ...change, applied: false },
    recipients: sameRecipients(current, change.after)
      ? change.before
      : undefined,
  };
}

/**
 * After undo or redo in the message: when the thank-you line went away, the
 * recipients go back; when it came back, they move again. Recipients the
 * user changed by hand in between are left alone. Edits between undo steps
 * keep `applied` in step (syncInstantIntroAfterEdit), so only an undo or redo
 * that crosses the line's own step moves anyone.
 */
export function reconcileInstantIntro(
  change: InstantIntroChange,
  { html, current }: { html: string; current: IntroRecipients },
): { change: InstantIntroChange; recipients?: IntroRecipients } {
  const present = messageStartsWithIntro(html, change.line);
  if (change.applied && !present) {
    return {
      change: { ...change, applied: false },
      recipients: sameRecipients(current, change.after)
        ? change.before
        : undefined,
    };
  }
  if (!change.applied && present) {
    return {
      change: { ...change, applied: true },
      recipients: sameRecipients(current, change.before)
        ? change.after
        : undefined,
    };
  }
  return { change };
}

function sameRecipients(a: IntroRecipients, b: IntroRecipients) {
  return a.to === b.to && a.cc === b.cc && a.bcc === b.bcc;
}
