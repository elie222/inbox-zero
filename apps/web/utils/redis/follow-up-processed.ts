import { env } from "@/env";
import { redis } from "@/utils/redis";
import type { Logger } from "@/utils/logger";

const FOLLOW_UP_PROCESSED_HISTORY_TTL_SECONDS = 7 * 24 * 60 * 60;

function getKey(emailAccountId: string, systemType: string) {
  return `follow-up:processed-history:${emailAccountId}:${systemType}`;
}

function isRedisConfigured() {
  return Boolean(env.REDIS_HTTP_URL && env.REDIS_HTTP_TOKEN);
}

/**
 * Returns cached Gmail historyIds for threads already verified as processed in
 * the follow-up ledger. Stores only opaque threadId -> historyId pairs (no email
 * content) so unchanged threads can be skipped before `threads.get` hydration.
 */
export async function getCachedProcessedFollowUpHistoryIds({
  emailAccountId,
  systemType,
  threadIds,
  logger,
}: {
  emailAccountId: string;
  systemType: string;
  threadIds: string[];
  logger?: Logger;
}): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!threadIds.length || !isRedisConfigured()) return result;

  try {
    const key = getKey(emailAccountId, systemType);
    const values = await redis.hmget<Record<string, string | null>>(
      key,
      ...threadIds,
    );
    if (!values) return result;

    for (const threadId of threadIds) {
      const historyId = values[threadId];
      if (typeof historyId === "string" && historyId.length > 0) {
        result.set(threadId, historyId);
      }
    }
  } catch (error) {
    logger?.warn("Failed to read cached follow-up processed history IDs", {
      error,
    });
  }

  return result;
}

export async function cacheProcessedFollowUpHistoryIds({
  emailAccountId,
  systemType,
  entries,
  logger,
}: {
  emailAccountId: string;
  systemType: string;
  entries: Array<{ threadId: string; historyId: string }>;
  logger?: Logger;
}): Promise<void> {
  if (!entries.length || !isRedisConfigured()) return;

  try {
    const key = getKey(emailAccountId, systemType);
    const record: Record<string, string> = {};
    for (const { threadId, historyId } of entries) {
      if (threadId && historyId) {
        record[threadId] = historyId;
      }
    }
    if (Object.keys(record).length === 0) return;

    await redis.hset(key, record);
    await redis.expire(key, FOLLOW_UP_PROCESSED_HISTORY_TTL_SECONDS);
  } catch (error) {
    logger?.warn("Failed to cache follow-up processed history IDs", {
      error,
    });
  }
}
