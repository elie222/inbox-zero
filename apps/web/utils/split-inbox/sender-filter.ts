import { z } from "zod";
import { canonicalizeEmailAddress, extractEmailAddresses } from "@/utils/email";

export const senderFilterSchema = z.string().refine((value) => {
  if (!value.startsWith("@")) return z.email().safeParse(value).success;
  const domain = value.slice(1);
  const labels = domain.split(".");
  return (
    domain.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
    )
  );
}, "Enter a sender email address or @domain.com");

export function matchesSenderFilter(sender: string, filter: string): boolean {
  const address = canonicalizeEmailAddress(sender);
  const normalizedFilter = filter.trim().toLowerCase();
  return normalizedFilter.startsWith("@")
    ? address.endsWith(normalizedFilter)
    : address === canonicalizeEmailAddress(filter);
}

/** Matches an address filter against a message's To and Cc headers. */
export function matchesRecipientFilter(
  headers: { to?: string | null; cc?: string | null },
  filter: string,
): boolean {
  return [headers.to, headers.cc].some((header) =>
    extractEmailAddresses(header ?? "").some((address) =>
      matchesSenderFilter(address, filter),
    ),
  );
}

/** Matches an address filter against a message's Cc header only. */
export function matchesCcFilter(
  headers: { cc?: string | null },
  filter: string,
): boolean {
  return extractEmailAddresses(headers.cc ?? "").some((address) =>
    matchesSenderFilter(address, filter),
  );
}

/**
 * Case-insensitive "subject contains", part words included. Every path that
 * matches a Subject split (local engine, Gmail and Outlook lists, the server
 * matcher behind notifications) uses this meaning.
 */
export function matchesSubjectFilter(
  subject: string | null | undefined,
  filter: string,
): boolean {
  const needle = filter.trim().toLowerCase();
  return !!needle && (subject ?? "").toLowerCase().includes(needle);
}
