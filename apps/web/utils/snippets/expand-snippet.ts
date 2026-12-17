import {
  extractEmailAddress,
  extractNameFromEmail,
  splitRecipientList,
} from "@/utils/email";
import { textToHtmlParagraphs } from "@/utils/string";

export type SnippetVariables = {
  date?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  myFirstName?: string;
  name?: string;
};

/** The variables a snippet can use without being asked, in display order. */
export const SNIPPET_VARIABLE_TOKENS = [
  "first_name",
  "last_name",
  "full_name",
  "email",
  "my_first_name",
  "date",
] as const;

const TOKEN_TO_VARIABLE: Record<string, keyof SnippetVariables> = {
  date: "date",
  email: "email",
  first_name: "firstName",
  full_name: "name",
  last_name: "lastName",
  my_first_name: "myFirstName",
  // Kept for snippets written before {full_name} existed.
  name: "name",
};

// "{anything else}" is a custom variable the user fills in on insert. Names
// start with a letter so code and JSON braces are left alone.
const VARIABLE_PATTERN = /\{([A-Za-z][A-Za-z0-9_ -]{0,39})\}/g;

/** Values typed in for custom variables, keyed by normalized name. */
export type SnippetCustomValues = Record<string, string>;

export function normalizeSnippetVariableName(name: string): string {
  return name.trim().toLowerCase();
}

export function snippetVariablesFromRecipient(
  recipientList?: string,
): SnippetVariables {
  const firstRecipient = splitRecipientList(recipientList ?? "")[0];
  if (!firstRecipient) return {};

  const email = extractEmailAddress(firstRecipient);
  const extractedName = extractNameFromEmail(firstRecipient);
  const name = displayNameFromExtracted(extractedName);
  const firstName = firstNameFromDisplay(name, email);
  const lastName = lastNameFromDisplay(name);

  return {
    email: email || undefined,
    firstName: firstName || undefined,
    ...(lastName ? { lastName } : {}),
    name: name || undefined,
  };
}

/** {my_first_name}: the first word of the sending account's name. */
export function snippetVariablesFromSender(
  senderName?: string | null,
): SnippetVariables {
  const name = displayNameFromExtracted(senderName?.trim() ?? "");
  const myFirstName = name.split(/\s+/)[0];
  return myFirstName ? { myFirstName } : {};
}

/** {date}: today, written out in the user's language. */
export function formatSnippetDate(date: Date, locale?: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "long" }).format(date);
  } catch {
    return new Intl.DateTimeFormat("en", { dateStyle: "long" }).format(date);
  }
}

/**
 * Variables in the given texts that have no value yet: custom ones, and
 * built-in ones whose value is unknown (no recipient, no account name). Each
 * name is listed once, as first written.
 */
export function findUnfilledSnippetVariables(
  texts: (string | null | undefined)[],
  variables: SnippetVariables,
): string[] {
  const found = new Map<string, string>();
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(VARIABLE_PATTERN)) {
      const name = match[1].trim();
      const key = normalizeSnippetVariableName(name);
      if (found.has(key)) continue;
      const builtIn = TOKEN_TO_VARIABLE[key];
      if (builtIn && variables[builtIn]?.trim()) continue;
      found.set(key, name);
    }
  }
  return [...found.values()];
}

export function expandSnippetContent(
  content: string,
  variables: SnippetVariables,
  custom: SnippetCustomValues = {},
): string {
  return content.replace(VARIABLE_PATTERN, (match, token: string) => {
    const key = normalizeSnippetVariableName(token);
    const builtIn = TOKEN_TO_VARIABLE[key];
    const value = builtIn ? variables[builtIn]?.trim() : undefined;
    if (value) return value;
    const typed = custom[key]?.trim();
    return typed || match;
  });
}

export function snippetContentToHtml(
  content: string,
  variables: SnippetVariables,
  custom: SnippetCustomValues = {},
): string {
  return textToHtmlParagraphs(expandSnippetContent(content, variables, custom));
}

function displayNameFromExtracted(extractedName: string): string {
  if (!extractedName || extractedName.includes("@")) return "";
  return extractedName;
}

function firstNameFromDisplay(name: string, email: string): string {
  if (name) return name.split(/\s+/)[0] ?? "";
  return email.split("@")[0] ?? "";
}

function lastNameFromDisplay(name: string): string {
  const words = name.split(/\s+/).filter(Boolean);
  return words.length > 1 ? (words.at(-1) ?? "") : "";
}
