import type { people_v1 } from "@googleapis/people";
import {
  ContactsAccessDeniedError,
  MAX_CONTACT_RESULTS,
  normalizeContactCandidates,
} from "@/utils/email/contact";
import { env } from "@/env";
import { canonicalizeEmailAddress } from "@/utils/email";
import {
  isGmailInsufficientPermissionsError,
  isGmailQuotaExceededError,
  isGmailRateLimitExceededError,
} from "@/utils/error";
import { extractErrorInfo } from "@/utils/gmail/retry";
import type { Logger } from "@/utils/logger";
import { sleep } from "@/utils/sleep";

const CONTACT_READ_MASK = "names,emailAddresses,photos";
const PHOTO_READ_MASK = "emailAddresses,photos";
const PHOTO_PAGE_SIZE = 1000;
const MAX_PHOTO_PAGES = 5;
// Bounds the cached map and the payload sent to the browser.
const MAX_CONTACT_PHOTOS = 2000;
// The People API rejects longer queries, and no name or address prefix is that long.
const MAX_PEOPLE_QUERY_LENGTH = 100;
const MAX_PEOPLE_SEARCH_RESULTS = 30;
const MAX_SAVED_CONTACT_FALLBACK_PAGES = 2;

export async function isSavedContact(client: people_v1.People, email: string) {
  const address = email.trim().toLowerCase();
  if (!address) return false;

  try {
    const signal = AbortSignal.timeout(3000);
    const matches = (person?: people_v1.Schema$Person) =>
      person?.emailAddresses?.some(
        ({ value }) => value?.trim().toLowerCase() === address,
      );
    const results = await searchSavedPeople(
      client,
      address.slice(0, MAX_PEOPLE_QUERY_LENGTH),
      {
        signal,
        readMask: "emailAddresses",
        pageSize: MAX_PEOPLE_SEARCH_RESULTS,
      },
    );
    if (results.some(({ person }) => matches(person))) return true;
    if (results.length < MAX_PEOPLE_SEARCH_RESULTS) return false;

    // Search also matches prefixes and names, and has no next page.
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_SAVED_CONTACT_FALLBACK_PAGES; page++) {
      const { data } = await client.people.connections.list(
        {
          resourceName: "people/me",
          personFields: "emailAddresses",
          sources: ["READ_SOURCE_TYPE_CONTACT"],
          pageSize: 1000,
          pageToken,
        },
        { signal, retry: false },
      );
      if (data.connections?.some(matches)) return true;
      pageToken = data.nextPageToken ?? undefined;
      if (!pageToken || signal.aborted) break;
    }
    return false;
  } catch (error) {
    if (isContactSourceDenied(error)) return false;
    throw error;
  }
}

export async function searchContacts(
  client: people_v1.People,
  query: string,
  logger: Logger,
) {
  if (query.length > MAX_PEOPLE_QUERY_LENGTH) return [];

  if (!env.NEXT_PUBLIC_GMAIL_OTHER_CONTACTS_ENABLED) {
    const onlySource = await loadContactSource(
      () => searchSavedContacts(client, query),
      "contacts",
      logger,
    );
    if (onlySource.deniedError) {
      throw new ContactsAccessDeniedError({ cause: onlySource.deniedError });
    }

    return normalizeContactCandidates(onlySource.contacts ?? []);
  }

  // Saved Google Contacts are only the address book the user curated. Gmail's
  // compose autocomplete also searches Other Contacts — people the user has
  // emailed — so both sources are required for Gmail-like suggestions.
  const [saved, other] = await Promise.all([
    loadContactSource(
      () => searchSavedContacts(client, query),
      "contacts",
      logger,
    ),
    loadContactSource(
      () => searchOtherContacts(client, query),
      "otherContacts",
      logger,
    ),
  ]);

  if (saved.deniedError && other.deniedError) {
    throw new ContactsAccessDeniedError({ cause: saved.deniedError });
  }

  return normalizeContactCandidates([
    ...(saved.contacts ?? []),
    ...(other.contacts ?? []),
  ]);
}

/** Real (non-placeholder) contact photos keyed by canonical email address. */
export async function listContactPhotos(
  client: people_v1.People,
  logger: Logger,
) {
  const [saved, other] = await Promise.all([
    loadContactSource(
      () =>
        listPeoplePages(async (pageToken) => {
          const res = await client.people.connections.list({
            resourceName: "people/me",
            personFields: PHOTO_READ_MASK,
            pageSize: PHOTO_PAGE_SIZE,
            pageToken,
          });
          return {
            people: res.data.connections,
            nextPageToken: res.data.nextPageToken,
          };
        }),
      "contacts",
      logger,
    ),
    env.NEXT_PUBLIC_GMAIL_OTHER_CONTACTS_ENABLED
      ? loadContactSource(
          () =>
            listPeoplePages(async (pageToken) => {
              const res = await client.otherContacts.list({
                readMask: PHOTO_READ_MASK,
                pageSize: PHOTO_PAGE_SIZE,
                pageToken,
              });
              return {
                people: res.data.otherContacts,
                nextPageToken: res.data.nextPageToken,
              };
            }),
          "otherContacts",
          logger,
        )
      : undefined,
  ]);

  // An empty map would be cached as "this account has no photos".
  if (saved.deniedError && (!other || other.deniedError))
    throw saved.deniedError;

  const photos: Record<string, string> = {};
  let count = 0;
  // Saved contacts come first so the user's own choice of photo wins.
  for (const person of [
    ...(saved.contacts ?? []),
    ...(other?.contacts ?? []),
  ]) {
    const photoUrl = getPhotoUrl(person);
    if (!photoUrl) continue;

    for (const emailAddress of person.emailAddresses ?? []) {
      if (!emailAddress.value) continue;
      const key = canonicalizeEmailAddress(emailAddress.value);
      if (photos[key]) continue;

      photos[key] = photoUrl;
      count++;
      if (count === MAX_CONTACT_PHOTOS) return photos;
    }
  }

  return photos;
}

async function loadContactSource<T>(
  load: () => Promise<T[]>,
  source: "contacts" | "otherContacts",
  logger: Logger,
) {
  try {
    return { contacts: await load(), deniedError: undefined };
  } catch (error) {
    if (!isContactSourceDenied(error)) throw error;

    logger.info("Gmail contact source not permitted", { source });
    return { contacts: undefined, deniedError: error };
  }
}

function isContactSourceDenied(error: unknown) {
  // Google 403 rate-limit payloads reuse PERMISSION_DENIED; do not treat them as missing access.
  if (
    isGmailRateLimitExceededError(error) ||
    isGmailQuotaExceededError(error)
  ) {
    return false;
  }

  if (isGmailInsufficientPermissionsError(error)) return true;

  const record = error as { code?: unknown; status?: unknown };
  if (
    record.status === "PERMISSION_DENIED" ||
    record.code === "PERMISSION_DENIED"
  ) {
    return true;
  }

  const errorInfo = extractErrorInfo(error);
  return (
    errorInfo.reason === "insufficientPermissions" ||
    errorInfo.googleErrorStatus === "PERMISSION_DENIED"
  );
}

async function searchSavedContacts(client: people_v1.People, query: string) {
  return mapSearchResults(await searchSavedPeople(client, query));
}

async function searchSavedPeople(
  client: people_v1.People,
  query: string,
  {
    signal,
    readMask = CONTACT_READ_MASK,
    pageSize = MAX_CONTACT_RESULTS,
  }: { signal?: AbortSignal; readMask?: string; pageSize?: number } = {},
) {
  const search = (query: string) => {
    const params = {
      query,
      readMask,
      pageSize,
    };
    return signal
      ? client.people.searchContacts(params, { signal, retry: false })
      : client.people.searchContacts(params);
  };

  // Google requires an empty-query warmup before searching its contact cache.
  if (query) await search("");

  // The optional blocker lookup cannot wait for the five-second cache retry.
  const res = signal
    ? await search(query)
    : await withContactCacheRetry(() => search(query));

  return res.data.results ?? [];
}

async function searchOtherContacts(client: people_v1.People, query: string) {
  if (query) {
    await client.otherContacts.search({
      query: "",
      readMask: CONTACT_READ_MASK,
      pageSize: MAX_CONTACT_RESULTS,
    });
  }

  const res = await withContactCacheRetry(() =>
    client.otherContacts.search({
      query,
      readMask: CONTACT_READ_MASK,
      pageSize: MAX_CONTACT_RESULTS,
    }),
  );

  return mapSearchResults(res.data.results);
}

function mapSearchResults(
  results: people_v1.Schema$SearchResult[] | undefined,
) {
  return (
    results?.flatMap((contact) => {
      const person = contact.person;
      if (!person) return [];

      return (person.emailAddresses ?? []).flatMap((emailAddress) =>
        emailAddress.value
          ? [
              {
                emailAddress: emailAddress.value,
                name: person.names?.[0]?.displayName ?? undefined,
                profilePictureUrl: getPhotoUrl(person),
              },
            ]
          : [],
      );
    }) ?? []
  );
}

async function listPeoplePages(
  loadPage: (pageToken: string | undefined) => Promise<{
    people: people_v1.Schema$Person[] | undefined;
    nextPageToken: string | null | undefined;
  }>,
) {
  const people: people_v1.Schema$Person[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < MAX_PHOTO_PAGES; page++) {
    const result = await loadPage(pageToken);
    people.push(...(result.people ?? []));
    pageToken = result.nextPageToken ?? undefined;
    if (!pageToken) break;
  }

  return people;
}

// Google fills in a generated letter tile when a person has no photo.
function getPhotoUrl(person: people_v1.Schema$Person) {
  return person.photos?.find((photo) => !photo.default)?.url ?? undefined;
}

async function withContactCacheRetry<T>(search: () => Promise<T>): Promise<T> {
  try {
    return await search();
  } catch (error) {
    const { status, googleErrorStatus, errorMessage, googleErrorMessage } =
      extractErrorInfo(error);
    if (
      (status !== 400 && googleErrorStatus !== "FAILED_PRECONDITION") ||
      ![errorMessage, googleErrorMessage].some(
        (message) =>
          typeof message === "string" && message.includes("cold cache data"),
      )
    ) {
      throw error;
    }

    // Google's lazy cache can still be rebuilding after the warmup returns.
    await sleep(5000);
    return search();
  }
}
