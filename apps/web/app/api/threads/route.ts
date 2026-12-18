import { NextResponse } from "next/server";
import { resolveNativeThreadsQuery } from "@/utils/split-inbox/native-categories";
import { withEmailProvider } from "@/utils/middleware";
import { threadsQuery, threadsView } from "@/utils/threads/validation";
import { loadThreads, toListThreads } from "@/utils/threads/load";
import { EMAIL_PROVIDER_RATE_LIMIT_MESSAGE } from "@/utils/error";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";
import { getProviderRateLimitRetryAfterSeconds } from "@/utils/email/rate-limit";

export const maxDuration = 30;

export const GET = withEmailProvider(
  "threads",
  async (request) => {
    const { emailProvider } = request;
    const { emailAccountId } = request.auth;

    const { searchParams } = new URL(request.url);
    const limit = searchParams.get("limit");
    const fromEmail = searchParams.get("fromEmail");
    const type = searchParams.get("type");
    const folderId = searchParams.get("folderId");
    const rawInboxSection = searchParams.get("inboxSection");
    const inboxSection =
      rawInboxSection === "focused" || rawInboxSection === "other"
        ? rawInboxSection
        : undefined;
    const category =
      searchParams.get("category") ??
      (rawInboxSection && !inboxSection ? rawInboxSection : undefined);
    const nextPageToken = searchParams.get("nextPageToken");
    const q = searchParams.get("q");
    const labelId = searchParams.get("labelId");
    const readLabelIds = (key: string) =>
      searchParams
        .getAll(key)
        .flatMap((value) => value.split(","))
        .map((labelId) => labelId.trim())
        .filter(Boolean);
    const labelIds = readLabelIds("labelIds");
    const anyLabelIds = readLabelIds("anyLabelIds");
    const after = searchParams.get("after");
    const before = searchParams.get("before");
    const isUnread = searchParams.get("isUnread");
    const anyOf = searchParams.get("anyOf");
    const view = threadsView.parse(searchParams.get("view"));

    const query = threadsQuery.parse({
      limit,
      fromEmail,
      toEmail: searchParams.get("toEmail"),
      ccEmail: searchParams.get("ccEmail"),
      subject: searchParams.get("subject"),
      type,
      folderId,
      inboxSection,
      category,
      splitId: searchParams.get("splitId"),
      nextPageToken,
      q,
      labelId,
      labelIds: labelIds.length ? labelIds : undefined,
      anyLabelIds: anyLabelIds.length ? anyLabelIds : undefined,
      after,
      before,
      isUnread,
      anyOf,
      excludeSplits: searchParams.get("excludeSplits"),
    });

    try {
      const resolved = await resolveNativeThreadsQuery({
        emailAccountId,
        emailProvider,
        query,
      });
      const threads = await loadThreads({
        query: resolved,
        emailAccountId,
        emailProvider,
        messageFormat: view === "list" ? "metadata" : "full",
      });
      return NextResponse.json(
        view === "list" ? toListThreads(threads) : threads,
      );
    } catch (error) {
      if (
        isEmailProviderRateLimitError({
          error,
          provider: emailProvider.name,
        })
      ) {
        const retryAfterSeconds = getProviderRateLimitRetryAfterSeconds({
          error,
          provider: emailProvider.name,
        });
        return NextResponse.json(
          { error: EMAIL_PROVIDER_RATE_LIMIT_MESSAGE, isKnownError: true },
          {
            status: 429,
            headers: retryAfterSeconds
              ? { "Retry-After": String(retryAfterSeconds) }
              : undefined,
          },
        );
      }

      request.logger.error("Error fetching threads", {
        error,
        emailAccountId,
      });
      return NextResponse.json(
        { error: "Failed to fetch threads" },
        { status: 500 },
      );
    }
  },
  { requestTiming: {} },
);

export type ThreadsResponse = Awaited<ReturnType<typeof loadThreads>>;

/** Slim rows for the mail list: `?view=list`. No message bodies or attachments. */
export type ThreadsListResponse = ReturnType<typeof toListThreads>;
