import type { gmail_v1 } from "@googleapis/gmail";
import { env } from "@/env";
import { redis } from "@/utils/redis";
import type { GmailSignature } from "@/utils/gmail/signature-settings";
import type { Logger } from "@/utils/logger";

const GMAIL_LABELS_CACHE_TTL_SECONDS = 10 * 60;
const GMAIL_SEND_AS_CACHE_TTL_SECONDS = 60 * 60;

export type CachedGmailLabel = Pick<
  gmail_v1.Schema$Label,
  | "id"
  | "name"
  | "type"
  | "color"
  | "labelListVisibility"
  | "messageListVisibility"
>;

function isRedisConfigured() {
  return Boolean(env.REDIS_HTTP_URL && env.REDIS_HTTP_TOKEN);
}

function labelsKey(emailAccountId: string) {
  return `gmail:labels:${emailAccountId}`;
}

function sendAsKey(emailAccountId: string) {
  return `gmail:send-as:${emailAccountId}`;
}

export async function getCachedGmailLabels(
  emailAccountId: string,
  logger?: Logger,
): Promise<CachedGmailLabel[] | null> {
  if (!emailAccountId || !isRedisConfigured()) return null;

  try {
    const cached = await redis.get<CachedGmailLabel[]>(
      labelsKey(emailAccountId),
    );
    return Array.isArray(cached) ? cached : null;
  } catch (error) {
    logger?.warn("Failed to read cached Gmail labels", { error });
    return null;
  }
}

export async function setCachedGmailLabels(
  emailAccountId: string,
  labels: gmail_v1.Schema$Label[],
  logger?: Logger,
): Promise<void> {
  if (!emailAccountId || !isRedisConfigured()) return;

  try {
    const minimal: CachedGmailLabel[] = labels.map((label) => ({
      id: label.id,
      name: label.name,
      type: label.type,
      color: label.color,
      labelListVisibility: label.labelListVisibility,
      messageListVisibility: label.messageListVisibility,
    }));
    await redis.set(labelsKey(emailAccountId), minimal, {
      ex: GMAIL_LABELS_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    logger?.warn("Failed to write cached Gmail labels", { error });
  }
}

export async function invalidateCachedGmailLabels(
  emailAccountId: string,
  logger?: Logger,
): Promise<void> {
  if (!emailAccountId || !isRedisConfigured()) return;

  try {
    await redis.del(labelsKey(emailAccountId));
  } catch (error) {
    logger?.warn("Failed to invalidate cached Gmail labels", { error });
  }
}

export async function getCachedGmailSendAs(
  emailAccountId: string,
  logger?: Logger,
): Promise<GmailSignature[] | null> {
  if (!emailAccountId || !isRedisConfigured()) return null;

  try {
    const cached = await redis.get<GmailSignature[]>(sendAsKey(emailAccountId));
    return Array.isArray(cached) ? cached : null;
  } catch (error) {
    logger?.warn("Failed to read cached Gmail sendAs", { error });
    return null;
  }
}

export async function setCachedGmailSendAs(
  emailAccountId: string,
  sendAs: GmailSignature[],
  logger?: Logger,
): Promise<void> {
  if (!emailAccountId || !isRedisConfigured()) return;

  try {
    await redis.set(sendAsKey(emailAccountId), sendAs, {
      ex: GMAIL_SEND_AS_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    logger?.warn("Failed to write cached Gmail sendAs", { error });
  }
}
