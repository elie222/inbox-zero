import { env } from "@/env";
import { redis } from "@/utils/redis";
import type { Logger } from "@/utils/logger";

// Well-known Outlook folder IDs (inbox, sentitems, drafts, archive, etc.) are
// stable for the lifetime of a mailbox.
const OUTLOOK_FOLDER_IDS_CACHE_TTL_SECONDS = 24 * 60 * 60;
const OUTLOOK_CATEGORY_MAP_CACHE_TTL_SECONDS = 5 * 60;

export async function getCachedOutlookFolderIds(
  emailAccountId: string,
  logger?: Logger,
): Promise<Record<string, string> | null> {
  if (!emailAccountId || !isRedisConfigured()) return null;

  try {
    const cached = await redis.get<Record<string, unknown>>(
      folderIdsKey(emailAccountId),
    );
    if (!cached || typeof cached !== "object" || Array.isArray(cached)) {
      return null;
    }

    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(cached)) {
      if (typeof value === "string" && value.length > 0) {
        result[key] = value;
      }
    }
    return result.inbox && result.archive ? result : null;
  } catch (error) {
    logger?.warn("Failed to read cached Outlook folder IDs", { error });
    return null;
  }
}

export async function setCachedOutlookFolderIds(
  emailAccountId: string,
  folderIds: Record<string, string>,
  logger?: Logger,
): Promise<void> {
  // Match OutlookClient.setFolderIdCache: only cache complete enough snapshots
  // that can distinguish Archive from custom folders.
  if (
    !emailAccountId ||
    !folderIds.inbox ||
    !folderIds.archive ||
    !isRedisConfigured()
  ) {
    return;
  }

  try {
    await redis.set(folderIdsKey(emailAccountId), folderIds, {
      ex: OUTLOOK_FOLDER_IDS_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    logger?.warn("Failed to write cached Outlook folder IDs", { error });
  }
}

export async function getCachedOutlookCategoryMap(
  emailAccountId: string,
  logger?: Logger,
): Promise<Map<string, string> | null> {
  if (!emailAccountId || !isRedisConfigured()) return null;

  try {
    const cached = await redis.get<Record<string, unknown>>(
      categoryMapKey(emailAccountId),
    );
    if (!cached || typeof cached !== "object" || Array.isArray(cached)) {
      return null;
    }

    const map = new Map<string, string>();
    for (const [displayName, id] of Object.entries(cached)) {
      if (typeof id === "string" && id.length > 0) {
        map.set(displayName, id);
      }
    }
    return map;
  } catch (error) {
    logger?.warn("Failed to read cached Outlook category map", { error });
    return null;
  }
}

export async function setCachedOutlookCategoryMap(
  emailAccountId: string,
  categoryMap: Map<string, string>,
  logger?: Logger,
): Promise<void> {
  if (!emailAccountId || !isRedisConfigured()) return;

  try {
    const record: Record<string, string> = Object.create(null);
    for (const [displayName, id] of categoryMap.entries()) {
      record[displayName] = id;
    }
    await redis.set(categoryMapKey(emailAccountId), record, {
      ex: OUTLOOK_CATEGORY_MAP_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    logger?.warn("Failed to write cached Outlook category map", { error });
  }
}

export async function invalidateCachedOutlookCategoryMap(
  emailAccountId: string,
  logger?: Logger,
): Promise<void> {
  if (!emailAccountId || !isRedisConfigured()) return;

  try {
    await redis.del(categoryMapKey(emailAccountId));
  } catch (error) {
    logger?.warn("Failed to invalidate cached Outlook category map", { error });
  }
}

function isRedisConfigured() {
  return Boolean(env.REDIS_HTTP_URL && env.REDIS_HTTP_TOKEN);
}

function folderIdsKey(emailAccountId: string) {
  return `outlook:folder-ids:${emailAccountId}`;
}

function categoryMapKey(emailAccountId: string) {
  return `outlook:category-map:${emailAccountId}`;
}
