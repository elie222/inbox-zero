import { NextResponse } from "next/server";
import { withEmailProvider } from "@/utils/middleware";
import { isGoogleProvider } from "@/utils/email/provider-types";
import type { EmailProvider } from "@/utils/email/types";
import { GmailLabel } from "@/utils/gmail/label";
import type { Logger } from "@/utils/logger";
import { redis } from "@/utils/redis";
import {
  getLabelCounts,
  type LabelCountsResponse,
} from "@/utils/email/label-counts";

// The mail sidebar fills counts in after first paint, so this must degrade
// rather than hang: a slow provider is worth less than an empty sidebar.
export const maxDuration = 15;

const CACHE_KEY_PREFIX = "label-counts";
const CACHE_TTL_SECONDS = 60;

export const GET = withEmailProvider(
  "labels/counts",
  async (request) => {
    const { emailProvider, logger } = request;
    const { emailAccountId } = request.auth;

    const cached = await getCachedCounts(emailAccountId, logger);
    if (cached) {
      return NextResponse.json(
        await refreshCachedInboxCount({ cached, emailProvider, logger }),
      );
    }

    const { anyFailed, ...response } = await getLabelCounts({
      emailProvider,
      logger,
    });
    // A transient lookup failure must not be frozen in the cache for a minute.
    if (response.counts.length && !anyFailed) {
      await setCachedCounts(emailAccountId, response, logger);
    }

    return NextResponse.json(response);
  },
  { requestTiming: {} },
);

async function refreshCachedInboxCount({
  cached,
  emailProvider,
  logger,
}: {
  cached: LabelCountsResponse;
  emailProvider: EmailProvider;
  logger: Logger;
}) {
  if (!cached.counts.some((count) => count.id === GmailLabel.INBOX)) {
    return cached;
  }

  try {
    let fresh: { total: number; unread: number };
    if (isGoogleProvider(emailProvider.name)) {
      // Not `getInboxStats`: for Gmail that reports message counts, while the
      // sidebar shows thread counts.
      const label = await emailProvider.getLabelById(GmailLabel.INBOX);
      if (!label) return cached;
      fresh = {
        total: label.threadsTotal ?? 0,
        unread: label.threadsUnread ?? 0,
      };
    } else {
      fresh = await emailProvider.getInboxStats();
    }

    return {
      ...cached,
      counts: cached.counts.map((count) =>
        count.id === GmailLabel.INBOX ? { ...count, ...fresh } : count,
      ),
    };
  } catch (error) {
    logger.warn("Failed to refresh cached inbox count", { error });
    return cached;
  }
}

function getCacheKey(emailAccountId: string) {
  return `${CACHE_KEY_PREFIX}:${emailAccountId}`;
}

async function getCachedCounts(emailAccountId: string, logger: Logger) {
  try {
    return await redis.get<LabelCountsResponse>(getCacheKey(emailAccountId));
  } catch (error) {
    logger.warn("Failed to read cached label counts", { error });
    return null;
  }
}

async function setCachedCounts(
  emailAccountId: string,
  response: LabelCountsResponse,
  logger: Logger,
) {
  try {
    await redis.set(getCacheKey(emailAccountId), response, {
      ex: CACHE_TTL_SECONDS,
    });
  } catch (error) {
    logger.warn("Failed to cache label counts", { error });
  }
}
