import { env } from "@/env";
import type { Logger } from "@/utils/logger";
import { redis } from "@/utils/redis";

// Long enough to cover a client retrying a call whose answer it lost, short
// enough that a later change of mind can be sent again.
const REPLY_SENT_TTL_SECONDS = 24 * 60 * 60;

type InvitationReply = {
  emailAccountId: string;
  messageId: string;
  response: string;
};

/** Whether this response to this invitation email was already emailed to the
 * organiser. Without Redis, or when it fails, nothing is known. */
export async function wasInvitationReplySent(
  reply: InvitationReply,
  logger: Logger,
) {
  if (!isRedisConfigured()) return false;
  try {
    return Boolean(await redis.get(getKey(reply)));
  } catch (error) {
    logger.warn("Failed to read calendar invitation reply marker", { error });
    return false;
  }
}

export async function markInvitationReplySent(
  reply: InvitationReply,
  logger: Logger,
) {
  if (!isRedisConfigured()) return;
  try {
    await redis.set(getKey(reply), "1", { ex: REPLY_SENT_TTL_SECONDS });
  } catch (error) {
    logger.warn("Failed to store calendar invitation reply marker", { error });
  }
}

function getKey({ emailAccountId, messageId, response }: InvitationReply) {
  return `calendar-invitation-reply:${emailAccountId}:${messageId}:${response}`;
}

function isRedisConfigured() {
  return Boolean(env.REDIS_HTTP_URL && env.REDIS_HTTP_TOKEN);
}
