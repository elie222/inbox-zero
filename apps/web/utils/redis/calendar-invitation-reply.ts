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

/** Whether the last response emailed to the organiser for this invitation
 * email is this one. A changed answer (accept, decline, accept) is sent again.
 * Without Redis, or when it fails, nothing is known. */
export async function wasInvitationReplySent(
  reply: InvitationReply,
  logger: Logger,
) {
  if (!isRedisConfigured()) return false;
  try {
    const lastSent = await redis.get<string>(getKey(reply));
    return lastSent === reply.response;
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
    // Overwrites the earlier answer, so only the last one sent is remembered.
    await redis.set(getKey(reply), reply.response, {
      ex: REPLY_SENT_TTL_SECONDS,
    });
  } catch (error) {
    logger.warn("Failed to store calendar invitation reply marker", { error });
  }
}

function getKey({
  emailAccountId,
  messageId,
}: Pick<InvitationReply, "emailAccountId" | "messageId">) {
  return `calendar-invitation-reply:${emailAccountId}:${messageId}`;
}

function isRedisConfigured() {
  return Boolean(env.REDIS_HTTP_URL && env.REDIS_HTTP_TOKEN);
}
