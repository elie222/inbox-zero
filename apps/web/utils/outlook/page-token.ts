import { z } from "zod";

const MICROSOFT_GRAPH_PAGE_TOKEN_HOSTS = new Set([
  "graph.microsoft.com",
  "graph.microsoft.us",
  "dod-graph.microsoft.us",
  "graph.microsoft.de",
  "microsoftgraph.chinacloudapi.cn",
  "canary.graph.microsoft.com",
]);

const URL_PAGE_TOKEN_PATTERN = /^(?:[a-z][a-z\d+.-]*:)?\/\//i;
const SDK_EMBEDDED_URL_PATTERN = /https:\/\//i;

export function isAbsoluteUrlPageToken(pageToken?: string | null): boolean {
  return Boolean(
    pageToken &&
      (URL_PAGE_TOKEN_PATTERN.test(pageToken) ||
        SDK_EMBEDDED_URL_PATTERN.test(pageToken)),
  );
}

export function isAllowedMicrosoftGraphPageToken(
  pageToken?: string | null,
): boolean {
  if (!isAbsoluteUrlPageToken(pageToken)) return true;

  try {
    const url = new URL(pageToken!);

    return (
      url.protocol === "https:" &&
      MICROSOFT_GRAPH_PAGE_TOKEN_HOSTS.has(url.hostname.toLowerCase()) &&
      (!url.port || url.port === "443")
    );
  } catch {
    return false;
  }
}

// Returns the URL to pass to Microsoft Graph if `pageToken` is an @odata.nextLink,
// `null` for opaque continuation tokens, or throws if the token is an absolute URL
// pointing somewhere other than a Graph endpoint (SSRF guard).
export function resolveMicrosoftGraphNextLink(
  pageToken?: string | null,
): string | null {
  if (!isAllowedMicrosoftGraphPageToken(pageToken)) {
    throw new Error("Invalid Outlook page token");
  }
  return normalizeGraphLink(pageToken);
}

export const microsoftGraphPageTokenSchema = z
  .string()
  .nullish()
  .refine(isAllowedMicrosoftGraphPageToken, { message: "Invalid page token" });

export const GRAPH_PAGINATION_ERROR =
  "Outlook pagination returned an invalid or repeated page";

// Keep one instance per enumeration. A partial search can stop at a stalled
// cursor, but a complete read must fail before acting on incomplete results.
export class GraphPagination {
  private readonly seen = new Set<string>();
  private previousSkip = 0;

  constructor(current?: string) {
    if (current) this.next(current);
  }

  get count() {
    return this.seen.size;
  }

  next(candidate?: string): string | undefined {
    if (!candidate || !isAllowedMicrosoftGraphPageToken(candidate)) return;
    const { key, skip } = graphCursor(candidate);
    if (this.seen.has(key)) return;
    if (skip !== null) {
      if (skip < this.previousSkip) return;
      if (skip === this.previousSkip && !key.startsWith("token:")) return;
    }
    this.seen.add(key);
    if (skip !== null) this.previousSkip = skip;
    return candidate;
  }

  requireNext(candidate?: string): string | undefined {
    if (!candidate) return;
    const link = resolveMicrosoftGraphNextLink(candidate);
    if (!link || !this.next(link)) {
      throw new Error(GRAPH_PAGINATION_ERROR);
    }
    return link;
  }
}

function normalizeGraphLink(pageToken?: string | null) {
  if (pageToken?.startsWith("/v1.0/") || pageToken?.startsWith("/beta/")) {
    return `https://graph.microsoft.com${pageToken}`;
  }
  return isAbsoluteUrlPageToken(pageToken) ? pageToken! : null;
}

const MESSAGE_QUERY_OPTIONS = new Set([
  "$top",
  "$orderby",
  "$filter",
  "$search",
  "$expand",
  "$select",
]);

function graphCursor(candidate: string) {
  const link = normalizeGraphLink(candidate);
  if (!link) return { key: `opaque:${candidate}`, skip: null };
  const url = new URL(link);
  // Graph can advance the opaque token while keeping the same offset.
  const token = url.searchParams.get("$skiptoken");
  const offset = url.searchParams.get("$skip");
  if (offset !== null && Number.isFinite(Number(offset))) {
    const skip = Number(offset);
    return { key: token ? `token:${token}` : `skip:${skip}`, skip };
  }
  if (token) return { key: `token:${token}`, skip: null };
  // A message list URL with only the original query options points back to page one.
  if (
    url.pathname.endsWith("/messages") &&
    [...url.searchParams.keys()].every((key) => MESSAGE_QUERY_OPTIONS.has(key))
  ) {
    return { key: "skip:0", skip: 0 };
  }
  return { key: url.href, skip: null };
}
