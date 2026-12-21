import { MailSplitFilterKind } from "@/generated/prisma/enums";
import { senderFilterSchema } from "@/utils/split-inbox/sender-filter";
import {
  isValidSubjectFilter,
  MAX_SPLIT_FILTERS,
  type MailSplitFilterDraft,
} from "@/utils/split-inbox/split-filters";
import { OLDER_THAN_OPTIONS } from "@/utils/split-inbox/split-query";
import {
  parseSearchToken,
  tokenizeSearchQuery,
} from "@/utils/tokenize-search-query";

export type SearchSplitDraft = {
  name: string;
  matchAll: boolean;
  filters: MailSplitFilterDraft[];
  /** Search terms no split condition can hold, in the order typed. */
  skipped: string[];
};

const ADDRESS_OPERATORS: Record<string, MailSplitFilterKind> = {
  from: MailSplitFilterKind.FROM,
  to: MailSplitFilterKind.TO,
  cc: MailSplitFilterKind.CC,
};

// Gmail writes ages in days, weeks, months or years; a split offers three.
const OLDER_THAN_ALIASES: Record<string, string> = {
  "3d": "3d",
  "1w": "1w",
  "7d": "1w",
  "1m": "1m",
  "30d": "1m",
};

const MAX_SPLIT_NAME_LENGTH = 60;

/**
 * Turns a mail search into split conditions (Superhuman's "New Split Inbox
 * from search"). A split is a slice of the inbox, so `in:inbox` is implied and
 * dropped; anything a split cannot express, such as free text or a date range,
 * is reported in `skipped` rather than silently widening the split.
 */
export function searchQueryToSplitDraft({
  query,
  labels,
  supportsStarred,
}: {
  query: string;
  /** The account's labels, to resolve `label:` by name. */
  labels: { id: string; name: string }[];
  supportsStarred: boolean;
}): SearchSplitDraft {
  const filters: MailSplitFilterDraft[] = [];
  const skipped: string[] = [];
  const used = new Set<string>();

  const add = (filter: MailSplitFilterDraft, token: string) => {
    const key = `${filter.kind}:${filter.value ?? ""}`.toLowerCase();
    if (used.has(key)) return;
    // Under "match all" a second sender, recipient or subject matches nothing.
    const singleValue =
      filter.kind === MailSplitFilterKind.FROM ||
      filter.kind === MailSplitFilterKind.TO ||
      filter.kind === MailSplitFilterKind.CC ||
      filter.kind === MailSplitFilterKind.SUBJECT ||
      filter.kind === MailSplitFilterKind.OLDER_THAN;
    if (
      (singleValue &&
        filters.some((existing) => existing.kind === filter.kind)) ||
      filters.length >= MAX_SPLIT_FILTERS
    ) {
      skipped.push(token);
      return;
    }
    used.add(key);
    filters.push(filter);
  };

  for (const token of tokenizeSearchQuery(query)) {
    const filter = tokenToFilter(token, labels, supportsStarred);
    if (filter === "implied") continue;
    if (filter) add(filter, token);
    else skipped.push(token);
  }

  return {
    name: query
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, MAX_SPLIT_NAME_LENGTH)
      .trim(),
    matchAll: true,
    filters,
    skipped,
  };
}

function tokenToFilter(
  token: string,
  labels: { id: string; name: string }[],
  supportsStarred: boolean,
): MailSplitFilterDraft | "implied" | null {
  const { excluded, operator, value } = parseSearchToken(token);
  if (excluded || !operator || !value) return null;

  const addressKind = ADDRESS_OPERATORS[operator];
  if (addressKind) {
    const address = normalizeAddress(value);
    return address ? { kind: addressKind, value: address } : null;
  }

  switch (operator) {
    case "subject": {
      const text = value.trim();
      return isValidSubjectFilter(text)
        ? { kind: MailSplitFilterKind.SUBJECT, value: text }
        : null;
    }
    case "is": {
      const state = value.toLowerCase();
      if (state === "unread")
        return { kind: MailSplitFilterKind.UNREAD, value: null };
      if (state === "starred" && supportsStarred)
        return { kind: MailSplitFilterKind.STARRED, value: null };
      return null;
    }
    case "in":
      return value.toLowerCase() === "inbox" ? "implied" : null;
    case "label": {
      const label = findLabel(labels, value);
      return label
        ? { kind: MailSplitFilterKind.LABEL, value: label.id }
        : null;
    }
    case "older_than": {
      const age = OLDER_THAN_ALIASES[value.toLowerCase()];
      return age && OLDER_THAN_OPTIONS.some((option) => option.value === age)
        ? { kind: MailSplitFilterKind.OLDER_THAN, value: age }
        : null;
    }
    default:
      return null;
  }
}

// Common generic top-level domains. Two-letter country domains are recognised
// by shape, so this list only needs the longer ones people meet in mail.
const GENERIC_TLDS = new Set([
  "com",
  "net",
  "org",
  "edu",
  "gov",
  "mil",
  "int",
  "info",
  "biz",
  "name",
  "pro",
  "app",
  "dev",
  "io",
  "ai",
  "xyz",
  "online",
  "site",
  "tech",
  "store",
  "shop",
  "cloud",
  "email",
  "mail",
  "news",
  "blog",
  "page",
  "website",
  "agency",
  "company",
  "group",
  "team",
  "studio",
  "digital",
  "media",
  "solutions",
  "services",
  "systems",
  "software",
  "network",
  "health",
  "finance",
  "bank",
  "insurance",
  "legal",
  "law",
  "events",
  "travel",
  "jobs",
  "careers",
  "academy",
  "school",
  "education",
  "life",
  "live",
  "world",
  "global",
  "museum",
  "aero",
  "coop",
  "mobi",
  "asia",
  "berlin",
  "london",
  "nyc",
  "paris",
  "tokyo",
  "eu",
]);

/** Whether a bare value such as "example.com" reads as a mail domain. */
export function looksLikeMailDomain(value: string) {
  const labels = value.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1];
  return /^[a-z]{2}$/.test(tld) || GENERIC_TLDS.has(tld);
}

function normalizeAddress(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.includes("@"))
    return senderFilterSchema.safeParse(trimmed).success ? trimmed : null;
  // A bare domain is how Gmail search writes a whole domain. Gmail also
  // matches part of an address ("from:first.last"), which a split cannot
  // hold, so only a value that ends in a known domain ending becomes @domain.
  if (!looksLikeMailDomain(trimmed)) return null;
  const candidate = `@${trimmed}`;
  return senderFilterSchema.safeParse(candidate).success ? candidate : null;
}

/**
 * Whether Cmd+K offers "New Split Inbox from search": a settled search in one
 * account, with the list (and so the split builder) on screen.
 */
export function canOfferSplitFromSearch({
  listVisible,
  isAllAccounts,
  searchQuery,
  searchSettled,
  hasSettings,
}: {
  listVisible: boolean;
  isAllAccounts: boolean;
  searchQuery: string | null | undefined;
  searchSettled: boolean;
  hasSettings: boolean;
}) {
  return (
    listVisible &&
    !isAllAccounts &&
    !!searchQuery?.trim() &&
    searchSettled &&
    hasSettings
  );
}

// Gmail search writes spaces and slashes in label names as hyphens.
function findLabel(labels: { id: string; name: string }[], value: string) {
  const wanted = searchLabelKey(value);
  return labels.find(
    (label) => label.id === value || searchLabelKey(label.name) === wanted,
  );
}

function searchLabelKey(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s/]+/g, "-");
}
