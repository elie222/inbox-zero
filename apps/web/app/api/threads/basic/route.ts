import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailProvider } from "@/utils/middleware";
import { threadsQuery } from "@/utils/threads/validation";
import { EMAIL_PROVIDER_RATE_LIMIT_MESSAGE, SafeError } from "@/utils/error";
import { isEmailProviderRateLimitError } from "@/utils/email/is-provider-rate-limit-error";

// Slim thread IDs + message IDs for bulk sender actions.
export type GetThreadsResponse = {
  threads: Array<{
    id: string;
    messages: Array<{ id: string }>;
  }>;
  nextPageToken?: string;
};

export const maxDuration = 30;

export const GET = withEmailProvider("threads/basic", async (request) => {
  const { emailProvider } = request;
  const { emailAccountId } = request.auth;

  const { searchParams } = new URL(request.url);
  // Object refinements make .pick() throw as of Zod 4.3. This route only
  // reads these fields, so the inbox-wide refinements do not apply.
  const query = z
    .object(threadsQuery.shape)
    .pick({
      fromEmail: true,
      labelId: true,
      limit: true,
      nextPageToken: true,
      type: true,
    })
    .parse({
      fromEmail: searchParams.get("fromEmail"),
      labelId: searchParams.get("labelId"),
      limit: searchParams.get("limit"),
      nextPageToken: searchParams.get("nextPageToken"),
      type: searchParams.get("type"),
    });

  try {
    const { threads, nextPageToken } = await emailProvider.getThreadsWithQuery({
      query,
      maxResults: query.limit || 100,
      pageToken: query.nextPageToken || undefined,
      messageFormat: "metadata",
      skipParticipantMessages: true,
    });

    return NextResponse.json({
      threads: threads.map((thread) => ({
        id: thread.id,
        messages: thread.messages.map((message) => ({ id: message.id })),
      })),
      nextPageToken,
    });
  } catch (error) {
    if (
      isEmailProviderRateLimitError({
        error,
        provider: emailProvider.name,
      })
    ) {
      throw new SafeError(EMAIL_PROVIDER_RATE_LIMIT_MESSAGE, 429);
    }

    request.logger.error("Error fetching basic threads", {
      error,
      emailAccountId,
    });
    return NextResponse.json(
      { error: "Failed to fetch threads" },
      { status: 500 },
    );
  }
});
