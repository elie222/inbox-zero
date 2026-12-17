import { extractNameFromEmail, splitRecipientList } from "@/utils/email";

/**
 * Who a sent message went to, as one short line: the first two names and a
 * count of the rest ("Ada, Bo and 3 more" is built by the caller from these).
 */
export function summarizeRecipients(recipients: string | null): {
  names: string[];
  more: number;
} {
  const all = splitRecipientList(recipients ?? "")
    .map((recipient) => extractNameFromEmail(recipient).trim())
    .filter(Boolean);
  const unique = [...new Set(all)];
  return { names: unique.slice(0, 2), more: Math.max(0, unique.length - 2) };
}

/** Where a row of the feed opens its conversation. */
export function recentOpenThreadPath(threadId: string): `/${string}` {
  return `/mail?type=sent&thread-id=${encodeURIComponent(threadId)}`;
}
