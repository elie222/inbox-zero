import type { ProviderMailboxSearch } from "@/utils/email/types";
import {
  extractHtmlContentIds,
  isEmbeddedInlineAttachment,
} from "@/utils/attachments/inline";
import { CALENDAR_INVITATION_LIMITS } from "@/utils/calendar/invitations/constants";
import { isSameCalendarInvitation } from "@/utils/calendar/invitations/content";
import { escapeSearchValue } from "@/utils/outlook/search-escape";
import PostalMime from "postal-mime";
import { ResponseType } from "@microsoft/microsoft-graph-client";
import type {
  Message,
  Attachment as GraphAttachment,
} from "@microsoft/microsoft-graph-types";
import type { ParsedMessage, Attachment } from "@/utils/types";
import type { OutlookClient } from "@/utils/outlook/client";
import { OutlookLabel, WELL_KNOWN_FOLDERS } from "./constants";
import type { OutlookSystemFolder } from "@/utils/outlook/folders";
import {
  encodeODataFilter,
  escapeODataString,
} from "@/utils/outlook/odata-escape";
import { withMicrosoftGraphRetry } from "@/utils/outlook/retry";
import { isNotFoundError } from "@/utils/outlook/errors";
import { formatEmailWithName } from "@/utils/email";
import type { Logger } from "@/utils/logger";
import { isOutlookThrottlingError } from "@/utils/error";
import { isMicrosoftEmulationEnabled } from "@/utils/outlook/oauth";
import {
  GraphPagination,
  resolveMicrosoftGraphNextLink,
} from "@/utils/outlook/page-token";
import {
  getCachedOutlookCategoryMap,
  getCachedOutlookFolderIds,
  setCachedOutlookCategoryMap,
  setCachedOutlookFolderIds,
} from "@/utils/redis/outlook-metadata-cache";

// Microsoft Graph enforces a 4-concurrent-request limit per mailbox. Cap cold
// well-known folder lookups below 4 so a single request never self-throttles.
const WELL_KNOWN_FOLDER_FETCH_CONCURRENCY = 3;

// Standard fields to select when fetching messages from Microsoft Graph API
// internetMessageId is the RFC 5322 Message-ID header, needed for cross-provider email threading
export const MESSAGE_LIST_SELECT_FIELDS =
  "id,conversationId,conversationIndex,internetMessageId,subject,bodyPreview,from,sender,replyTo,toRecipients,ccRecipients,receivedDateTime,createdDateTime,isDraft,isRead,flag,categories,parentFolderId,hasAttachments,webLink,inferenceClassification";
export const MESSAGE_SELECT_FIELDS = `${MESSAGE_LIST_SELECT_FIELDS},bccRecipients,body,internetMessageHeaders`;

// contentId belongs to fileAttachment, so selecting it without this type cast
// makes Graph reject the entire attachment collection query.
export const MESSAGE_EXPAND_ATTACHMENTS =
  "attachments($select=id,name,contentType,size,isInline,microsoft.graph.fileAttachment/contentId)";

// Outlook keeps its own copy of the invitation on the user's calendar and links
// the email to it. The calendar lookup needs that id to sync the RSVP. The type
// cast scopes the expand to invitations, so plain messages are unaffected.
const MESSAGE_EXPAND_LINKED_EVENT =
  "microsoft.graph.eventMessage/event($select=id)";

export async function getFolderIds(
  client: OutlookClient,
  logger: Logger,
  options: { includeDrafts?: boolean; signal?: AbortSignal } = {},
) {
  options.signal?.throwIfAborted();
  const includeDrafts = options.includeDrafts ?? true;
  const folderEntries = Object.entries(WELL_KNOWN_FOLDERS).filter(
    ([key]) => includeDrafts || key !== "drafts",
  );
  const hasAllRequestedFolders = (folders: Record<string, string>) =>
    folderEntries.every(([key]) => Boolean(folders[key]));

  let cachedFolderIds = client.getFolderIdCache();
  if (cachedFolderIds && (!includeDrafts || cachedFolderIds.drafts)) {
    return cachedFolderIds;
  }

  const emailAccountId = client.getEmailAccountId?.();
  if (!cachedFolderIds && emailAccountId) {
    const redisCached = await getCachedOutlookFolderIds(emailAccountId, logger);
    if (redisCached) {
      client.setFolderIdCache(redisCached);
      cachedFolderIds = redisCached;
      if (hasAllRequestedFolders(redisCached)) {
        return redisCached;
      }
    }
  }

  const existingFolderIds = cachedFolderIds ?? {};
  const entriesToFetch = folderEntries.filter(
    ([key]) => !existingFolderIds[key],
  );

  if (entriesToFetch.length === 0) {
    return existingFolderIds;
  }

  const wellKnownFolders: Array<[string, string | null]> = [];
  for (
    let i = 0;
    i < entriesToFetch.length;
    i += WELL_KNOWN_FOLDER_FETCH_CONCURRENCY
  ) {
    const batch = entriesToFetch.slice(
      i,
      i + WELL_KNOWN_FOLDER_FETCH_CONCURRENCY,
    );
    const batchResults = await Promise.all(
      batch.map(async ([key, folderName]) => {
        const response: { id?: string | null } = await withMicrosoftGraphRetry(
          () => {
            options.signal?.throwIfAborted();
            const request = client
              .getClient()
              .api(`/me/mailFolders/${folderName}`)
              .select("id");
            return (
              options.signal
                ? request.options({ signal: options.signal })
                : request
            ).get();
          },
          logger,
        ).catch((error) => {
          options.signal?.throwIfAborted();
          logWellKnownFolderFetchError(logger, folderName, error);
          return { id: null };
        });

        return [key, response.id ?? null] as [string, string | null];
      }),
    );
    wellKnownFolders.push(...batchResults);
  }

  const fetchedFolderIds = wellKnownFolders.reduce(
    (acc, [key, id]) => {
      if (id) acc[key] = id;
      return acc;
    },
    {} as Record<string, string>,
  );

  const mergedFolderIds = { ...existingFolderIds, ...fetchedFolderIds };
  client.setFolderIdCache(mergedFolderIds);
  if (emailAccountId && hasAllRequestedFolders(mergedFolderIds)) {
    await setCachedOutlookFolderIds(emailAccountId, mergedFolderIds, logger);
  }

  return mergedFolderIds;
}

export async function getCategoryMap(
  client: OutlookClient,
  logger: Logger,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  signal?.throwIfAborted();
  const cachedMap = client.getCategoryMapCache();
  if (cachedMap) return cachedMap;

  const emailAccountId = client.getEmailAccountId?.();
  if (emailAccountId) {
    const redisCached = await getCachedOutlookCategoryMap(
      emailAccountId,
      logger,
    );
    if (redisCached) {
      client.setCategoryMapCache(redisCached);
      return redisCached;
    }
  }

  try {
    const response: { value: Array<{ id?: string; displayName?: string }> } =
      await withMicrosoftGraphRetry(() => {
        signal?.throwIfAborted();
        const request = client.getClient().api("/me/outlook/masterCategories");
        return (signal ? request.options({ signal }) : request).get();
      }, logger);

    const categoryMap = new Map<string, string>();
    for (const category of response.value) {
      if (category.displayName && category.id) {
        categoryMap.set(category.displayName, category.id);
      }
    }

    client.setCategoryMapCache(categoryMap);
    if (emailAccountId) {
      await setCachedOutlookCategoryMap(emailAccountId, categoryMap, logger);
    }
    return categoryMap;
  } catch (error) {
    signal?.throwIfAborted();
    logger.warn("Failed to fetch category map", { error });
    return new Map();
  }
}

function getOutlookLabels(
  message: Message,
  parentFolderType: ParsedMessage["parentFolderType"],
  categoryMap?: Map<string, string>,
): string[] {
  const labels: string[] = [];

  // Check if message is a draft
  if (message.isDraft) {
    labels.push(OutlookLabel.DRAFT);
  }

  // Handle read/unread status - Outlook uses isRead property, not a label
  // isRead can be true, false, or undefined/null
  if (message.isRead === false) {
    labels.push(OutlookLabel.UNREAD);
  }

  if (message.flag?.flagStatus === "flagged") {
    labels.push(OutlookLabel.STARRED);
  }

  if (parentFolderType && parentFolderType !== "unknown")
    labels.push(parentFolderType);

  // Add category labels - map names to IDs when category map is available
  if (message.categories) {
    for (const categoryName of message.categories) {
      const categoryId = categoryMap?.get(categoryName);
      labels.push(categoryId ?? categoryName);
    }
  }

  // Remove duplicates
  return [...new Set(labels)];
}

const OUTLOOK_SEARCH_DISALLOWED_CHARS = /[?]/g;

// Pattern to detect KQL field syntax: fieldname:value (e.g., participants:email@example.com)
// Excludes URL schemes (http, https, ftp, mailto, file) which should be treated as text
const KQL_FIELD_PATTERN = /^(\w+):.+$/;
const KQL_FIELD_TOKEN_PATTERN = /\b(\w+):(?:"([^"]*)"|(\S+))/g;
const URL_SCHEME_PATTERN = /^(https?|ftp|mailto|file):/i;
const KQL_BOOLEAN_OPERATOR_PATTERN = /\b(?:AND|OR|NOT)\b/i;
const KQL_BOOLEAN_PATTERN = /\b(?:AND|OR|NOT)\b/gi;
const KQL_GROUPING_DETECTION_PATTERN = /[()]/;
const KQL_GROUPING_PATTERN = /[()]/g;
// Stripped only when degrading a failed KQL query to free-text fallback, since
// comparison filters and read-state terms hurt keyword recall there.
const OUTLOOK_COMPARISON_FILTER_PATTERN =
  /\b(?:received(?:DateTime)?|sent(?:DateTime)?)\s*(?:>=|<=|>|<)\s*\S+/gi;

/**
 * Sanitizes a value for use in KQL queries.
 * Removes disallowed characters and escapes special characters.
 */
export function sanitizeKqlValue(value: string): string {
  const normalized = value.trim();
  if (!normalized) return "";

  return escapeSearchValue(
    normalized
      .replace(OUTLOOK_SEARCH_DISALLOWED_CHARS, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

/**
 * Sanitizes a KQL field query (e.g., participants:email@example.com).
 * Graph rejects an unquoted property-scoped $search with "character ':' is not valid",
 * so the whole expression is quoted and the value is quoted inside it.
 */
export function sanitizeKqlFieldQuery(query: string): string {
  const colonIndex = query.indexOf(":");
  if (colonIndex === -1) return query;

  const field = query.slice(0, colonIndex);
  const value = unwrapQuotes(
    query
      .slice(colonIndex + 1)
      .replace(OUTLOOK_SEARCH_DISALLOWED_CHARS, " ")
      .replace(/\s+/g, " ")
      .trim(),
  ).trim();

  if (!value) return `${field}:`;

  return JSON.stringify(`${field}:"${escapeSearchValue(value)}"`);
}

/**
 * Sanitizes a regular text query for KQL.
 * Removes internal double quotes and wraps the entire query in outer quotes.
 */
export function sanitizeKqlTextQuery(query: string): string {
  let sanitized = query
    .replace(OUTLOOK_SEARCH_DISALLOWED_CHARS, " ")
    .replace(/"/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  sanitized = sanitized.replace(/\\/g, "\\\\");

  return `"${sanitized}"`;
}

function sanitizeComplexKqlQueryAsText(query: string): string {
  const collapsedToText = collapseOutlookSearchQueryToText(query);

  return sanitizeKqlTextQuery(collapsedToText);
}

export function buildOutlookSearchFallbackQuery(query: string): string | null {
  const normalized = query.trim();
  if (!normalized) return null;

  const collapsedToText = collapseOutlookSearchQueryToText(normalized);
  if (!collapsedToText) return null;

  const fallbackQuery = sanitizeKqlTextQuery(collapsedToText);
  const currentQuery = sanitizeOutlookSearchQuery(normalized).sanitized;

  return fallbackQuery === currentQuery ? null : fallbackQuery;
}

function hasTrailingContentAfterQuotedFieldValue(value: string): boolean {
  if (!value.startsWith('"')) return false;

  const closingQuoteIndex = value.indexOf('"', 1);
  if (closingQuoteIndex === -1) return false;

  return value.slice(closingQuoteIndex + 1).trim().length > 0;
}

function isComplexKqlFieldQuery(query: string): boolean {
  const colonIndex = query.indexOf(":");
  if (colonIndex === -1) return false;

  const value = query.slice(colonIndex + 1).trim();
  if (!value) return false;

  if (KQL_BOOLEAN_OPERATOR_PATTERN.test(query)) return true;
  if (KQL_GROUPING_DETECTION_PATTERN.test(query)) return true;
  if (/\s+\w+:(?:"[^"]*"|\S+)/.test(value)) return true;

  return hasTrailingContentAfterQuotedFieldValue(value);
}

export function sanitizeOutlookSearchQuery(query: string): {
  sanitized: string;
  wasSanitized: boolean;
} {
  const normalized = query.trim();
  if (!normalized) {
    return { sanitized: "", wasSanitized: false };
  }

  // Check if this is a KQL field syntax query (e.g., participants:email@example.com)
  // but exclude URL schemes which should be treated as text
  if (
    KQL_FIELD_PATTERN.test(normalized) &&
    !URL_SCHEME_PATTERN.test(normalized)
  ) {
    if (isComplexKqlFieldQuery(normalized)) {
      return {
        sanitized: sanitizeComplexKqlQueryAsText(normalized),
        wasSanitized: true,
      };
    }

    return {
      sanitized: sanitizeKqlFieldQuery(normalized),
      wasSanitized: true,
    };
  }

  return {
    sanitized: sanitizeKqlTextQuery(normalized),
    wasSanitized: true,
  };
}

function collapseOutlookSearchQueryToText(query: string): string {
  return stripStandaloneOutlookStateTerms(query)
    .replace(
      KQL_FIELD_TOKEN_PATTERN,
      (_match, field: string, quotedValue?: string, bareValue?: string) => {
        const value = quotedValue ?? bareValue ?? "";
        if (
          /^(true|false)$/i.test(value) &&
          /^(hasattachments?|attachment|isread|read|unread)$/i.test(field)
        ) {
          return " ";
        }

        return ` ${value} `;
      },
    )
    .replace(OUTLOOK_COMPARISON_FILTER_PATTERN, " ")
    .replace(KQL_GROUPING_PATTERN, " ")
    .replace(KQL_BOOLEAN_PATTERN, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function getOutlookComparisonFilters(query: string) {
  return Array.from(
    query.matchAll(OUTLOOK_COMPARISON_FILTER_PATTERN),
    (match) => match[0].trim(),
  );
}

export function stripOutlookComparisonFilters(query: string) {
  return query.replace(OUTLOOK_COMPARISON_FILTER_PATTERN, " ");
}

export function stripStandaloneOutlookStateTerms(query: string) {
  return splitOutlookQueryTerms(query)
    .filter((term) => {
      const normalized = term.replace(/^[()]+|[()]+$/g, "").toLowerCase();
      return normalized !== "read" && normalized !== "unread";
    })
    .join(" ");
}

export function getStandaloneOutlookStateTerms(query: string) {
  return splitOutlookQueryTerms(query)
    .map((term) => term.replace(/^[()]+|[()]+$/g, "").toLowerCase())
    .filter((term) => term === "read" || term === "unread");
}

function splitOutlookQueryTerms(query: string) {
  const terms: string[] = [];
  let current = "";
  let inQuotes = false;

  for (const char of query) {
    if (char === '"') {
      inQuotes = !inQuotes;
      current += char;
      continue;
    }

    if (!inQuotes && /\s/.test(char)) {
      if (current) {
        terms.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (current) {
    terms.push(current);
  }

  return terms;
}

type OutlookMetadataFilters = {
  isRead?: boolean;
  starred?: boolean;
  hasAttachment?: boolean;
  categoryNames: string[];
};

function createOutlookMetadataFilters(options: {
  searchQuery?: string;
  readState?: "read" | "unread";
  categoryNames?: string[];
  starred?: boolean;
  hasAttachment?: boolean;
}): {
  filters: OutlookMetadataFilters;
  odataFilters: string[];
} {
  const stateTerms = getStandaloneOutlookStateTerms(options.searchQuery ?? "");
  const hasRead = stateTerms.includes("read");
  const hasUnread = stateTerms.includes("unread");
  const queryReadState =
    hasRead === hasUnread ? undefined : hasRead ? "read" : "unread";
  const readState = options.readState ?? queryReadState;
  const filters: OutlookMetadataFilters = {
    starred: options.starred,
    hasAttachment: options.hasAttachment,
    isRead:
      readState === "read" ? true : readState === "unread" ? false : undefined,
    categoryNames: [...new Set(options.categoryNames ?? [])],
  };

  return {
    filters,
    odataFilters: createOutlookMetadataODataFilters(filters),
  };
}

function matchesOutlookMetadataFilters(
  message: Message,
  filters: OutlookMetadataFilters,
) {
  if (
    typeof filters.isRead === "boolean" &&
    message.isRead !== filters.isRead
  ) {
    return false;
  }

  if (
    filters.starred !== undefined &&
    (message.flag?.flagStatus === "flagged") !== filters.starred
  )
    return false;
  if (
    filters.hasAttachment !== undefined &&
    Boolean(message.hasAttachments) !== filters.hasAttachment
  )
    return false;

  if (filters.categoryNames.length) {
    const messageCategories = new Set(message.categories ?? []);
    return filters.categoryNames.every((categoryName) =>
      messageCategories.has(categoryName),
    );
  }

  return true;
}

function matchesOutlookSender(message: Message, normalizedFromEmail: string) {
  return (
    message.from?.emailAddress?.address?.trim().toLowerCase() ===
    normalizedFromEmail
  );
}

function createOutlookMetadataODataFilters(filters: OutlookMetadataFilters) {
  const odataFilters: string[] = [];

  if (typeof filters.isRead === "boolean") {
    odataFilters.push(`isRead eq ${filters.isRead}`);
  }

  if (filters.starred !== undefined)
    odataFilters.push(
      `flag/flagStatus ${filters.starred ? "eq" : "ne"} 'flagged'`,
    );
  if (filters.hasAttachment !== undefined)
    odataFilters.push(`hasAttachments eq ${filters.hasAttachment}`);

  for (const categoryName of filters.categoryNames) {
    odataFilters.push(
      `categories/any(category: category eq '${escapeODataString(categoryName)}')`,
    );
  }

  return odataFilters;
}

export async function queryBatchMessages(
  client: OutlookClient,
  options: {
    searchQuery?: string; // Pure search query
    dateFilters?: string[]; // Array of OData date filters
    maxResults?: number;
    pageToken?: string;
    folderId?: string;
    fromEmail?: string;
    readState?: "read" | "unread";
    categoryNames?: string[];
    includeDrafts?: boolean;
    mailboxSearch?: ProviderMailboxSearch;
  },
  logger: Logger,
) {
  const { searchQuery, dateFilters, pageToken, folderId } = options;
  const normalizedFromEmail = options.fromEmail?.trim().toLowerCase();

  const MAX_RESULTS = 20;

  const maxResults = Math.min(options.maxResults || MAX_RESULTS, MAX_RESULTS);

  // Is this true for Microsoft Graph API or was it copy pasted from Gmail?
  if (options.maxResults && options.maxResults > MAX_RESULTS) {
    logger.warn(
      "Max results is greater than 20, which will cause rate limiting",
      {
        maxResults,
      },
    );
  }

  const [folderIds, categoryMap] = await Promise.all([
    getFolderIds(client, logger, {
      includeDrafts:
        Boolean(options.includeDrafts) || folderId?.toLowerCase() === "drafts",
    }),
    getCategoryMap(client, logger),
  ]);
  const parseMessages = (messages: Message[]) =>
    convertMessages(messages, folderIds, categoryMap, options.includeDrafts);
  // Messages carry the folder's opaque id, so a well-known name like "inbox" must be resolved before comparing.
  const expectedParentFolderId = resolveFolderId(folderId, folderIds);

  let readState = options.readState;
  if (options.mailboxSearch?.read !== undefined) {
    readState = options.mailboxSearch.read ? "read" : "unread";
  }
  const metadataSearch = createOutlookMetadataFilters({
    searchQuery: options.mailboxSearch ? undefined : searchQuery,
    readState,
    categoryNames: options.categoryNames,
    starred:
      options.mailboxSearch?.starred ??
      (options.mailboxSearch?.mailbox === "starred" ? true : undefined),
    hasAttachment: options.mailboxSearch?.hasAttachment,
  });

  const matchesClientSideFilters = (message: Message) => {
    if (
      expectedParentFolderId &&
      message.parentFolderId !== expectedParentFolderId
    )
      return false;
    if (
      normalizedFromEmail &&
      !matchesOutlookSender(message, normalizedFromEmail)
    ) {
      return false;
    }
    return matchesOutlookMetadataFilters(message, metadataSearch.filters);
  };

  const nextLink = resolveMicrosoftGraphNextLink(pageToken);
  if (nextLink) {
    const response = await getContinuationPage(client, nextLink, logger);

    const filteredMessages = response.value.filter(matchesClientSideFilters);
    const isSearchPage = new URL(
      nextLink,
      "https://graph.microsoft.com",
    ).searchParams.has("$search");
    const messages = await parseMessages(
      isSearchPage
        ? await normalizeOutlookSearchIds(client, filteredMessages, logger)
        : filteredMessages,
    );

    return {
      messages,
      nextPageToken: nextMessagePage(nextLink, response, logger),
    };
  }

  const rawSearchQuery = options.mailboxSearch
    ? outlookMailboxText(options.mailboxSearch)
    : stripStandaloneOutlookStateTerms(searchQuery?.trim() || "").trim();
  const parsedQueryDateFilters = options.mailboxSearch
    ? null
    : parsePureOutlookDateFilters(rawSearchQuery);
  const effectiveDateFilters = [
    ...(dateFilters ?? []),
    ...(parsedQueryDateFilters ?? []),
  ];
  const { sanitized: cleanedSearchQuery, wasSanitized } = options.mailboxSearch
    ? { sanitized: rawSearchQuery, wasSanitized: false }
    : parsedQueryDateFilters
      ? { sanitized: "", wasSanitized: false }
      : sanitizeOutlookSearchQuery(rawSearchQuery);
  const effectiveSearchQuery = cleanedSearchQuery || undefined;

  logger.info("Building Outlook request", {
    maxResults,
    hasSearchQuery: !!effectiveSearchQuery,
    hasDateFilters: effectiveDateFilters.length > 0,
    pageToken,
    folderId,
    hasMetadataFilters: metadataSearch.odataFilters.length > 0,
    queryWasSanitized: wasSanitized,
  });

  // Build the base request
  let request = createMessagesRequest(client, folderId).top(maxResults);

  let nextPageToken: string | undefined;

  // Determine if we have a search query vs pure filters
  const hasSearchQuery = !!effectiveSearchQuery;
  const hasDateFilters = effectiveDateFilters.length > 0;

  // Only apply folder filtering if a specific folderId is requested
  // API already excludes Junk/Deleted by default, and drafts are filtered in convertMessages
  const folderFilter = folderId
    ? `parentFolderId eq '${escapeODataString(folderId)}'`
    : undefined;

  if (hasSearchQuery) {
    // Search path - use $search parameter
    logger.info("Using search path", {
      rawSearchQuery,
      effectiveSearchQuery,
      queryWasSanitized: wasSanitized,
      folderFilter,
      metadataFilters: metadataSearch.odataFilters,
    });

    // The Graph SDK does not URL-encode $search, so a raw "#" or "&" would cut the query off.
    request = request.search(encodeURIComponent(effectiveSearchQuery!));

    const pagination = new GraphPagination();
    let response: MessagesPage = await withMicrosoftGraphRetry(
      () => request.get(),
      logger,
    );

    let totalFound = response.value.length;
    const filteredMessages = response.value.filter(matchesClientSideFilters);
    let pagesFetched = 1;
    let currentNextLink = pagination.next(response["@odata.nextLink"]);
    if (response["@odata.nextLink"] && !currentNextLink) {
      logger.warn("Stopping Outlook pagination on a non-advancing next link");
    }

    const hasClientSideFilter = Boolean(
      expectedParentFolderId ||
        normalizedFromEmail ||
        metadataSearch.odataFilters.length > 0,
    );

    while (
      hasClientSideFilter &&
      filteredMessages.length === 0 &&
      currentNextLink &&
      pagesFetched < MAX_SEARCH_FILTER_PAGES
    ) {
      response = await getContinuationPage(client, currentNextLink, logger);
      pagesFetched += 1;
      totalFound += response.value.length;
      filteredMessages.push(...response.value.filter(matchesClientSideFilters));
      const nextCandidate = response["@odata.nextLink"];
      currentNextLink = pagination.next(nextCandidate);
      if (nextCandidate && !currentNextLink) {
        logger.warn("Stopping Outlook pagination on a non-advancing next link");
      }
    }

    const messages = await parseMessages(
      await normalizeOutlookSearchIds(client, filteredMessages, logger),
    );

    nextPageToken = currentNextLink;

    logger.info("Search results", {
      totalFound,
      pagesFetched,
      filteredByFolder: folderId ? filteredMessages.length : undefined,
      messageCount: messages.length,
      hasNextPageToken: !!nextPageToken,
    });

    return { messages, nextPageToken };
  } else {
    // Filter path - use $filter parameter for date filters or folder-only queries
    const filters: string[] = [];

    if (metadataSearch.odataFilters.length) {
      filters.push(...metadataSearch.odataFilters);
    }

    if (options.fromEmail) {
      filters.push(
        `from/emailAddress/address eq '${escapeODataString(options.fromEmail)}'`,
      );
    }

    // Add date filters if provided
    if (hasDateFilters) {
      filters.push(...effectiveDateFilters);
    }

    const combinedFilter =
      filters.length > 0 ? filters.join(" and ") : undefined;

    logger.info("Using filter path", {
      folderFilter,
      metadataFilters: metadataSearch.odataFilters,
      dateFilters: effectiveDateFilters,
      hasSenderFilter: !!normalizedFromEmail,
    });

    // Only apply filter if we have something to filter
    if (combinedFilter) {
      request = request.filter(encodeODataFilter(combinedFilter));
    }

    // Graph rejects $orderby combined with $filter on sender, metadata,
    // or non-receivedDateTime properties (InefficientFilter), so only sort when those are absent
    if (
      !metadataSearch.odataFilters.length &&
      !options.fromEmail &&
      !effectiveDateFilters.some(
        (filter) => !filter.startsWith("receivedDateTime "),
      )
    ) {
      request = request.orderby("receivedDateTime DESC");
    }

    const response: { value: Message[]; "@odata.nextLink"?: string } =
      await withMicrosoftGraphRetry(() => request.get(), logger);
    const messages = await parseMessages(response.value);

    nextPageToken = nextMessagePage(nextLink, response, logger);

    logger.info("Filter results", {
      messageCount: messages.length,
      hasNextPageToken: !!nextPageToken,
      hasSenderFilter: !!normalizedFromEmail,
    });

    return { messages, nextPageToken };
  }
}

export async function queryMessagesWithFilters(
  client: OutlookClient,
  options: {
    filters?: string[]; // OData filter expressions to AND together
    dateFilters?: string[]; // additional date filters like receivedDateTime gt/lt
    maxResults?: number;
    pageToken?: string;
    folderId?: string; // if omitted, defaults to inbox OR archive
  },
  logger: Logger,
) {
  const { filters = [], dateFilters = [], pageToken, folderId } = options;

  const MAX_RESULTS = 20;
  const maxResults = Math.min(options.maxResults || MAX_RESULTS, MAX_RESULTS);
  if (options.maxResults && options.maxResults > MAX_RESULTS) {
    logger.warn(
      "Max results is greater than 20, which will cause rate limiting",
      {
        maxResults: options.maxResults,
      },
    );
  }

  const [folderIds, categoryMap] = await Promise.all([
    getFolderIds(client, logger, { includeDrafts: false }),
    getCategoryMap(client, logger),
  ]);

  const nextLink = resolveMicrosoftGraphNextLink(pageToken);
  if (nextLink) {
    const response: { value: Message[]; "@odata.nextLink"?: string } =
      await withMicrosoftGraphRetry(
        () => client.getClient().api(nextLink).get(),
        logger,
      );

    const messages = await convertMessages(
      response.value,
      folderIds,
      categoryMap,
    );
    return {
      messages,
      nextPageToken: nextMessagePage(nextLink, response, logger),
    };
  }

  const inboxFolderId = folderIds.inbox;
  const archiveFolderId = folderIds.archive;

  // Build base request
  let request = createMessagesRequest(client).top(maxResults);

  // Build folder filter safely (avoid empty IDs)
  let folderFilter: string | undefined;
  if (folderId) {
    folderFilter = `parentFolderId eq '${escapeODataString(folderId)}'`;
  } else {
    const folderClauses: string[] = [];
    if (inboxFolderId) {
      folderClauses.push(
        `parentFolderId eq '${escapeODataString(inboxFolderId)}'`,
      );
    }
    if (archiveFolderId) {
      folderClauses.push(
        `parentFolderId eq '${escapeODataString(archiveFolderId)}'`,
      );
    }
    if (folderClauses.length === 1) {
      folderFilter = folderClauses[0];
    } else if (folderClauses.length > 1) {
      folderFilter = `(${folderClauses.join(" or ")})`;
    } else {
      folderFilter = undefined; // omit folder clause entirely if none present
    }
  }

  const combinedFilters = [
    ...(folderFilter ? [folderFilter] : []),
    ...dateFilters,
    ...filters,
  ].filter(Boolean);
  const combinedFilter = combinedFilters.join(" and ");

  if (combinedFilter) {
    request = request.filter(encodeODataFilter(combinedFilter));
  }

  const response: { value: Message[]; "@odata.nextLink"?: string } =
    await withMicrosoftGraphRetry(() => request.get(), logger);

  const messages = await convertMessages(
    response.value,
    folderIds,
    categoryMap,
  );

  return {
    messages,
    nextPageToken: nextMessagePage(nextLink, response, logger),
  };
}

async function convertMessages(
  messages: Message[],
  folderIds: Record<string, string>,
  categoryMap?: Map<string, string>,
  includeDrafts = false,
): Promise<ParsedMessage[]> {
  return messages
    .filter((message: Message) => includeDrafts || !message.isDraft)
    .map((message: Message) => convertMessage(message, folderIds, categoryMap));
}

export async function queryMessagesWithAttachments(
  client: OutlookClient,
  options: {
    maxResults?: number;
    pageToken?: string;
  },
  logger: Logger,
): Promise<{
  messages: ParsedMessage[];
  nextPageToken?: string;
}> {
  const MAX_RESULTS = 20;
  const maxResults = Math.min(options.maxResults || MAX_RESULTS, MAX_RESULTS);

  const categoryMap = await getCategoryMap(client, logger);

  const nextLink = resolveMicrosoftGraphNextLink(options.pageToken);
  if (nextLink) {
    const response: { value: Message[]; "@odata.nextLink"?: string } =
      await withMicrosoftGraphRetry(
        () => client.getClient().api(nextLink).get(),
        logger,
      );

    // Sort in memory for consistent ordering across all pages
    const sortedMessages = response.value.sort((a, b) => {
      const dateA = new Date(a.receivedDateTime || 0).getTime();
      const dateB = new Date(b.receivedDateTime || 0).getTime();
      return dateB - dateA;
    });

    const messages = await convertMessages(sortedMessages, {}, categoryMap);
    return {
      messages,
      nextPageToken: nextMessagePage(nextLink, response, logger),
    };
  }

  // Build request with hasAttachments filter
  // Note: createMessagesRequest already includes .expand(MESSAGE_EXPAND_ATTACHMENTS)
  // Avoid adding .orderby() to prevent "restriction or sort order is too complex" error
  const request = createMessagesRequest(client)
    .top(maxResults)
    .filter("hasAttachments eq true");

  const response: { value: Message[]; "@odata.nextLink"?: string } =
    await withMicrosoftGraphRetry(() => request.get(), logger);

  // Sort in memory to avoid "restriction or sort order is too complex" error
  const sortedMessages = response.value.sort((a, b) => {
    const dateA = new Date(a.receivedDateTime || 0).getTime();
    const dateB = new Date(b.receivedDateTime || 0).getTime();
    return dateB - dateA;
  });

  const messages = await convertMessages(sortedMessages, {}, categoryMap);

  logger.info("Messages with attachments fetched", {
    messageCount: messages.length,
    hasNextPageToken: !!response["@odata.nextLink"],
  });

  return {
    messages,
    nextPageToken: nextMessagePage(nextLink, response, logger),
  };
}

/** The message as MIME, headers and parts included. */
export async function getRawMessage(
  messageId: string,
  client: OutlookClient,
  logger: Logger,
): Promise<Buffer> {
  const raw: ArrayBuffer = await withMicrosoftGraphRetry(
    () =>
      client
        .getClient()
        .api(`/me/messages/${encodeURIComponent(messageId)}/$value`)
        .responseType(ResponseType.ARRAYBUFFER)
        .get(),
    logger,
  );
  return Buffer.from(raw);
}

export async function getMessage(
  messageId: string,
  client: OutlookClient,
  logger: Logger,
  options?: { includeCalendarContent?: boolean },
): Promise<ParsedMessage> {
  const message: Message & { event?: { id?: string } } =
    await withMicrosoftGraphRetry(
      () =>
        createMessageRequest(client, messageId, {
          includeLinkedCalendarEvent: options?.includeCalendarContent,
        }).get(),
      logger,
    );

  const [folderIds, categoryMap] = await Promise.all([
    getFolderIds(client, logger, { includeDrafts: false }),
    getCategoryMap(client, logger),
  ]);

  const parsed = convertMessage(message, folderIds, categoryMap, logger);
  if (options?.includeCalendarContent && parsed.isMeetingInvitation) {
    try {
      const raw: string = await withMicrosoftGraphRetry(
        () =>
          client
            .getClient()
            .api(`/me/messages/${encodeURIComponent(messageId)}/$value`)
            .responseType(ResponseType.TEXT)
            .get(),
        logger,
      );
      if (raw.length <= 2_000_000) {
        const mime = await PostalMime.parse(raw, {
          attachmentEncoding: "utf8",
        });
        const calendars = mime.attachments.filter(
          (attachment) =>
            attachment.mimeType === "text/calendar" ||
            attachment.mimeType === "application/ics",
        );
        const contents = calendars.map((attachment) =>
          String(attachment.content),
        );
        const content = contents[0];
        if (
          calendars.length > CALENDAR_INVITATION_LIMITS.attachments ||
          contents.some(
            (candidate) =>
              candidate.length > CALENDAR_INVITATION_LIMITS.content ||
              !isSameCalendarInvitation(candidate, content),
          )
        ) {
          parsed.isMeetingInvitation = false;
        } else if (content !== undefined) {
          parsed.calendarContent = content;
        }
      }
    } catch (error) {
      logger.warn("Failed to read calendar MIME content; using attachments", {
        error,
      });
    }
    if (parsed.isMeetingInvitation) parsed.calendarEventId = message.event?.id;
  }
  return parsed;
}

export async function getMessages(
  client: OutlookClient,
  options: {
    query?: string;
    maxResults?: number;
    pageToken?: string;
  },
  logger: Logger,
) {
  const top = options.maxResults || 20;
  const nextLink = resolveMicrosoftGraphNextLink(options.pageToken);
  let request = nextLink
    ? client.getClient().api(nextLink)
    : createMessagesRequest(client).top(top);

  if (!nextLink && options.query) {
    request = request.filter(
      encodeODataFilter(
        `contains(subject, '${escapeODataString(options.query)}')`,
      ),
    );
  }

  const response: { value: Message[]; "@odata.nextLink"?: string } =
    await withMicrosoftGraphRetry(() => request.get(), logger);

  const [folderIds, categoryMap] = await Promise.all([
    getFolderIds(client, logger, { includeDrafts: false }),
    getCategoryMap(client, logger),
  ]);
  const messages = await convertMessages(
    response.value,
    folderIds,
    categoryMap,
  );

  return {
    messages,
    nextPageToken: nextMessagePage(nextLink, response, logger),
  };
}

/**
 * Helper to create a request for fetching multiple messages with standard fields selected.
 * Returns a typed request builder that can be chained with .filter(), .top(), etc.
 */
export function createMessagesRequest(
  client: OutlookClient,
  folderId?: string,
) {
  return client
    .getClient()
    .api(
      folderId
        ? `/me/mailFolders/${encodeURIComponent(folderId)}/messages`
        : "/me/messages",
    )
    .select(MESSAGE_SELECT_FIELDS)
    .expand(MESSAGE_EXPAND_ATTACHMENTS);
}

/**
 * Helper to create a request for fetching a single message with standard fields selected.
 */
export function createMessageRequest(
  client: OutlookClient,
  messageId: string,
  options?: { includeLinkedCalendarEvent?: boolean },
) {
  return client
    .getClient()
    .api(`/me/messages/${messageId}`)
    .select(MESSAGE_SELECT_FIELDS)
    .expand(
      options?.includeLinkedCalendarEvent
        ? [MESSAGE_EXPAND_ATTACHMENTS, MESSAGE_EXPAND_LINKED_EVENT]
        : MESSAGE_EXPAND_ATTACHMENTS,
    );
}

/**
 * Converts Outlook message recipients array to comma-separated string
 * Format: "Name1 <email1@example.com>, Name2 <email2@example.com>"
 */
export function formatRecipientsList(
  recipients:
    | Array<{
        emailAddress?: { name?: string | null; address?: string | null } | null;
      }>
    | null
    | undefined,
): string | undefined {
  if (!recipients || recipients.length === 0) return;

  const formatted = recipients
    .map((recipient) =>
      formatOutlookAddress(
        recipient.emailAddress?.name,
        recipient.emailAddress?.address,
      ),
    )
    .filter(Boolean)
    .join(", ");

  return formatted || undefined;
}

export function convertMessage(
  message: Message,
  folderIds: Record<string, string> = {},
  categoryMap?: Map<string, string>,
  logger?: Logger,
): ParsedMessage {
  const bodyContent = message.body?.content || "";
  const bodyType = message.body?.contentType?.toLowerCase() as
    | "text"
    | "html"
    | undefined;

  const parentFolderType = getParentFolderType(message, folderIds);
  const labelIds = getOutlookLabels(message, parentFolderType, categoryMap);
  const date =
    message.receivedDateTime ||
    message.createdDateTime ||
    new Date().toISOString();

  logger?.trace("Converting Outlook message", () => ({
    messageId: message.id,
    subject: message.subject,
    isDraft: message.isDraft,
    parentFolderId: message.parentFolderId,
    folderIds,
    labelIds,
  }));

  const textPlain = bodyType === "text" ? bodyContent : undefined;
  const textHtml = bodyType === "html" ? bodyContent : undefined;
  const { attachments, inline } = partitionOutlookAttachments(
    message.attachments,
    { html: textHtml, text: textPlain },
  );

  return {
    isMeetingInvitation:
      "@odata.type" in message &&
      message["@odata.type"] === "#microsoft.graph.eventMessageRequest"
        ? true
        : undefined,
    id: message.id || "",
    threadId: message.conversationId || "",
    externalUrl: message.webLink || undefined,
    snippet: message.bodyPreview || "",
    textPlain,
    textHtml,
    bodyContentType: bodyType,
    headers: {
      from:
        formatOutlookAddress(
          message.from?.emailAddress?.name,
          message.from?.emailAddress?.address,
        ) || "",
      to: formatRecipientsList(message.toRecipients) || "",
      "reply-to": formatRecipientsList(message.replyTo),
      cc: formatRecipientsList(message.ccRecipients),
      bcc: formatRecipientsList(message.bccRecipients),
      subject: message.subject || "",
      date,
      // RFC 5322 Message-ID header, needed for cross-provider email threading (e.g., Outlook -> Gmail)
      "message-id": message.internetMessageId || "",
      "in-reply-to": getInternetHeader(message, "in-reply-to") ?? undefined,
      "list-unsubscribe":
        getInternetHeader(message, "list-unsubscribe") ?? undefined,
      "list-unsubscribe-post":
        getInternetHeader(message, "list-unsubscribe-post") ?? undefined,
      "x-simplelogin-envelope-to": getInternetHeader(
        message,
        "x-simplelogin-envelope-to",
      ),
    },
    subject: message.subject || "",
    date,
    labelIds,
    inboxSection: normalizeInboxSection(message.inferenceClassification),
    parentFolderId: message.parentFolderId || undefined,
    parentFolderType,
    internalDate: date,
    historyId: "",
    inline,
    attachments,
    hasAttachment:
      (attachments?.length ?? 0) > 0 || (message.hasAttachments ?? undefined),
    conversationIndex: message.conversationIndex,
    rawRecipients: {
      from: message.from,
      toRecipients: message.toRecipients,
      ccRecipients: message.ccRecipients,
    },
  };
}

function getParentFolderType(
  message: Message,
  folderIds: Record<string, string>,
): OutlookSystemFolder | "unknown" | null {
  if (!message.parentFolderId) return "unknown";
  const folderKey = Object.entries(folderIds).find(
    ([, id]) => id === message.parentFolderId,
  )?.[0];
  const types = {
    [WELL_KNOWN_FOLDERS.inbox]: OutlookLabel.INBOX,
    [WELL_KNOWN_FOLDERS.sentitems]: OutlookLabel.SENT,
    [WELL_KNOWN_FOLDERS.drafts]: OutlookLabel.DRAFT,
    [WELL_KNOWN_FOLDERS.archive]: OutlookLabel.ARCHIVE,
    [WELL_KNOWN_FOLDERS.junkemail]: OutlookLabel.SPAM,
    [WELL_KNOWN_FOLDERS.deleteditems]: OutlookLabel.TRASH,
  };
  return (
    types[folderKey as keyof typeof types] ??
    (folderIds.inbox && folderIds.archive ? null : "unknown")
  );
}

function normalizeInboxSection(value: unknown): ParsedMessage["inboxSection"] {
  return value === "focused" || value === "other" ? value : null;
}

function partitionOutlookAttachments(
  graphAttachments: GraphAttachment[] | undefined | null,
  body: { html?: string; text?: string },
): {
  attachments: Attachment[] | undefined;
  inline: ParsedMessage["inline"];
} {
  if (!graphAttachments || graphAttachments.length === 0) {
    return { attachments: undefined, inline: [] };
  }

  let htmlContentIds: Set<string> | undefined;
  const attachments: Attachment[] = [];
  const inline: ParsedMessage["inline"] = [];

  for (const attachment of graphAttachments) {
    const contentId =
      ("contentId" in attachment && typeof attachment.contentId === "string"
        ? attachment.contentId
        : undefined) || "";
    const mimeType = attachment.contentType || "application/octet-stream";
    const parsed: Attachment = {
      filename: attachment.name || "",
      mimeType,
      size: attachment.size || 0,
      attachmentId: attachment.id || "",
      headers: {
        "content-type": attachment.contentType || "",
        "content-disposition": attachment.isInline ? "inline" : "attachment",
        "content-description": "",
        "content-transfer-encoding": "",
        "content-id": contentId,
      },
    };
    const isGraphInline = Boolean(attachment.isInline);
    if (isGraphInline && !htmlContentIds && body.html) {
      htmlContentIds = extractHtmlContentIds(body.html);
    }
    if (
      isEmbeddedInlineAttachment({
        inline: isGraphInline,
        mimeType,
        contentId,
        html: body.html,
        text: body.text,
        htmlContentIds,
      })
    ) {
      inline.push(parsed);
    } else {
      attachments.push(parsed);
    }
  }

  return {
    attachments: attachments.length ? attachments : undefined,
    inline,
  };
}

function logWellKnownFolderFetchError(
  logger: Logger,
  folderName: string,
  error: unknown,
) {
  const log = isOutlookThrottlingError(error) ? logger.info : logger.warn;
  log("Failed to get well-known folder", {
    folderName,
    error,
  });
}

function getInternetHeader(message: Message, name: string) {
  return (
    message.internetMessageHeaders?.find(
      (header) => header.name?.toLowerCase() === name,
    )?.value ?? undefined
  );
}

/** Maps a well-known folder name (`inbox`, `sentitems`, ...) to its id. Other ids pass through. */
function resolveFolderId(
  folderId: string | undefined,
  folderIds: Record<string, string>,
): string | undefined {
  if (!folderId) return;
  return folderIds[folderId.toLowerCase()] ?? folderId;
}

function outlookMailboxText(search: ProviderMailboxSearch): string {
  if (!search.text) return "";
  const terms =
    search.text.match === "phrase"
      ? [search.text.value]
      : search.text.value.trim().split(/\s+/).filter(Boolean);
  if (!terms.some((term) => term.trim())) return "";
  const expression = terms
    .map((term) => {
      const literal = `"${escapeSearchValue(term)}"`;
      return search.text?.field === "any"
        ? literal
        : `${search.text?.field}:${literal}`;
    })
    .join(" AND ");
  return JSON.stringify(expression);
}

async function normalizeOutlookSearchIds(
  client: OutlookClient,
  messages: Message[],
  logger: Logger,
): Promise<Message[]> {
  const inputIds = [
    ...new Set(messages.flatMap((message) => (message.id ? [message.id] : []))),
  ];
  if (!inputIds.length) return messages;

  // The emulator already uses stable IDs and does not implement Exchange ID translation.
  if (isMicrosoftEmulationEnabled()) return messages;

  // Graph's $search can return folder-dependent REST IDs despite the ImmutableId preference.
  const response: { value: { sourceId: string; targetId?: string }[] } =
    await withMicrosoftGraphRetry(
      () =>
        client.getClient().api("/me/translateExchangeIds").post({
          inputIds,
          sourceIdType: "restId",
          targetIdType: "restImmutableEntryId",
        }),
      logger,
    );
  const ids = new Map(
    response.value.map((item) => [item.sourceId, item.targetId]),
  );
  const unresolvedIds = inputIds.filter((id) => !ids.get(id));
  if (unresolvedIds.length) {
    logger.warn("Some Outlook search messages could not be resolved", {
      unresolvedCount: unresolvedIds.length,
      messageCount: messages.length,
    });
    logger.trace("Unresolved Outlook search message IDs", {
      messageIds: unresolvedIds,
    });
  }
  return messages.flatMap((message) => {
    const id = message.id ? ids.get(message.id) : null;
    return id ? [{ ...message, id }] : [];
  });
}

function unwrapQuotes(value: string): string {
  return value.length > 1 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

type MessagesPage = { value: Message[]; "@odata.nextLink"?: string };

// Page tokens come from the client, so cap how many single reads one can trigger.
const MAX_CONTINUATION_PAGE_SIZE = 20;
const MAX_SEARCH_FILTER_PAGES = 5;

// Graph fails a whole page with a 404 when one message in it can't be read,
// and that page fails the same way on every retry. Reading the page one message
// at a time drops only the unreadable message so paging can move past it.
async function getContinuationPage(
  client: OutlookClient,
  nextLink: string,
  logger: Logger,
): Promise<MessagesPage> {
  const getPage = (url: string): Promise<MessagesPage> =>
    withMicrosoftGraphRetry(() => client.getClient().api(url).get(), logger);

  try {
    return await getPage(nextLink);
  } catch (error) {
    const url = new URL(nextLink);
    const skip = Number(url.searchParams.get("$skip") ?? Number.NaN);
    const top = Number(url.searchParams.get("$top") ?? Number.NaN);
    if (
      !isNotFoundError(error) ||
      url.searchParams.has("$search") ||
      url.searchParams.has("$skiptoken") ||
      !Number.isSafeInteger(skip) ||
      !Number.isSafeInteger(skip + top) ||
      skip < 0 ||
      !(top > 0 && top <= MAX_CONTINUATION_PAGE_SIZE)
    )
      throw error;

    const messages: Message[] = [];
    let unreadableCount = 0;
    let hasMore = true;
    for (let offset = skip; offset < skip + top && hasMore; offset++) {
      url.searchParams.set("$top", "1");
      url.searchParams.set("$skip", String(offset));
      try {
        const single = await getPage(url.toString());
        messages.push(...single.value);
        hasMore = Boolean(nextMessagePage(url.toString(), single, logger));
      } catch (singleError) {
        if (!isNotFoundError(singleError)) throw singleError;
        unreadableCount++;
      }
    }
    // A page with nothing readable is more likely a deleted folder than
    // unreadable messages, so it keeps failing as before.
    if (!messages.length) throw error;

    logger.warn("Skipped unreadable Outlook messages in a page", {
      unreadableCount,
      skip,
    });
    if (!hasMore) return { value: messages };
    url.searchParams.set("$top", String(top));
    url.searchParams.set("$skip", String(skip + top));
    return { value: messages, "@odata.nextLink": url.toString() };
  }
}

function nextMessagePage(
  current: string | null,
  response: MessagesPage,
  logger: Logger,
) {
  const candidate = response["@odata.nextLink"];
  if (!candidate) return;
  const next = new GraphPagination(current ?? undefined).next(candidate);
  if (!next)
    logger.warn("Stopping Outlook pagination on a non-advancing next link");
  return next;
}

const PURE_OUTLOOK_DATE_CLAUSE_PATTERN =
  /^(received(?:DateTime)?|sent(?:DateTime)?)\s*(>=|<=|>|<)\s*(\S+)(?:\s+(?:AND\s+)?)?/i;
const ISO_DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,7}))?)?(Z|([+-])(\d{2}):(\d{2}))$/i;

// Converts a query composed solely of received/sent date comparisons (e.g.
// `received>=2026-04-01`) into OData $filter clauses so Graph can evaluate them
// alongside sender/folder/read-state filters without fragile KQL $search.
function parsePureOutlookDateFilters(query: string): string[] | null {
  let remaining = query.trim();
  if (!remaining) return null;

  const filters: string[] = [];
  while (remaining.length > 0) {
    const match = remaining.match(PURE_OUTLOOK_DATE_CLAUSE_PATTERN);
    if (!match) return null;

    const [, rawField, operator, rawDate] = match;
    const clause = toODataDateFilter(rawField, operator, rawDate);
    if (!clause) return null;

    filters.push(clause);
    remaining = remaining.slice(match[0].length);
  }

  return filters.length > 0 ? filters : null;
}

function isValidCalendarDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day
  );
}

function toODataDateFilter(
  rawField: string,
  operator: string,
  rawDate: string,
): string | null {
  const field = rawField.toLowerCase().startsWith("sent")
    ? "sentDateTime"
    : "receivedDateTime";
  const dateOnlyMatch = rawDate.match(ISO_DATE_ONLY_PATTERN);
  if (dateOnlyMatch) {
    const [, yearStr, monthStr, dayStr] = dateOnlyMatch;
    const year = Number(yearStr);
    const month = Number(monthStr);
    const day = Number(dayStr);
    if (!isValidCalendarDate(year, month, day)) {
      return null;
    }

    const startOfDay = new Date(Date.UTC(year, month - 1, day));
    if (operator === ">=") return `${field} ge ${startOfDay.toISOString()}`;
    if (operator === "<") return `${field} lt ${startOfDay.toISOString()}`;

    const nextDay = new Date(Date.UTC(year, month - 1, day + 1));
    if (operator === "<=") return `${field} lt ${nextDay.toISOString()}`;
    if (operator === ">") return `${field} ge ${nextDay.toISOString()}`;
    return null;
  }

  const dateTimeMatch = rawDate.match(ISO_DATE_TIME_PATTERN);
  if (!dateTimeMatch) return null;

  const [
    ,
    yearStr,
    monthStr,
    dayStr,
    hourStr,
    minuteStr,
    secondStr,
    fraction,
    ,
    ,
    offsetHourStr,
    offsetMinuteStr,
  ] = dateTimeMatch;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  const second = secondStr ? Number(secondStr) : 0;
  const offsetHour = offsetHourStr ? Number(offsetHourStr) : 0;
  const offsetMinute = offsetMinuteStr ? Number(offsetMinuteStr) : 0;
  if (
    !isValidCalendarDate(year, month, day) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return null;
  }

  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) return null;

  const isoLiteral =
    fraction && fraction.length > 3
      ? `${parsed.toISOString().replace(/\.\d+Z$/, "")}.${fraction}Z`
      : parsed.toISOString();
  const odataOperator =
    operator === ">="
      ? "ge"
      : operator === ">"
        ? "gt"
        : operator === "<="
          ? "le"
          : "lt";
  return `${field} ${odataOperator} ${isoLiteral}`;
}

function formatOutlookAddress(
  rawName: string | null | undefined,
  address: string | null | undefined,
): string {
  if (!address) return "";
  if (!rawName || rawName === address) return address;
  // Quote names with RFC 5322 separators so recipient/from headers cannot split
  // a display name into an extra address.
  const name = /[,;"<>:\\()]/.test(rawName)
    ? `"${rawName.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    : rawName;
  return formatEmailWithName(name, address);
}
