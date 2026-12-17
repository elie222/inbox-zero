import { env } from "@/env";
import type { Logger } from "@/utils/logger";
import { redis } from "@/utils/redis";

// Long enough to cover a client retrying a call whose answer it lost, short
// enough that a later change of mind can be sent again.
const REPLY_SENT_TTL_SECONDS = 24 * 60 * 60;

// Puts the earlier answer back, but only while the key still holds the claim
// being released, so a later call's claim is never overwritten.
const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == "" then return redis.call("DEL", KEYS[1]) end
redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3])
return 1
`;

type InvitationReply = {
  emailAccountId: string;
  messageId: string;
  response: string;
};

type InvitationReplyClaim =
  | { claimed: false }
  | { claimed: true; release: () => Promise<void> };

/** Claims emailing this response to the organiser of this invitation email.
 * One atomic write stores the response and returns the one stored before, so
 * of two calls with the same answer only one may send. A changed answer
 * (accept, decline, accept) is claimed again. Call release when the send
 * fails, so a retry can send. Without Redis, or when it fails, every call
 * may send. */
export async function claimInvitationReply(
  reply: InvitationReply,
  logger: Logger,
): Promise<InvitationReplyClaim> {
  if (!isRedisConfigured()) return { claimed: true, release: async () => {} };
  const key = getKey(reply);
  let previous: string | null;
  try {
    previous = await redis.set<string>(key, reply.response, {
      ex: REPLY_SENT_TTL_SECONDS,
      get: true,
    });
  } catch (error) {
    logger.warn("Failed to claim calendar invitation reply", { error });
    // The key may still hold an earlier answer, which would later suppress
    // that answer as already sent although this one went out after it.
    await clearInvitationReply(key, logger);
    return { claimed: true, release: async () => {} };
  }
  if (previous === reply.response) return { claimed: false };
  return {
    claimed: true,
    release: async () => {
      try {
        await redis.eval(
          RELEASE_SCRIPT,
          [key],
          [reply.response, previous ?? "", String(REPLY_SENT_TTL_SECONDS)],
        );
      } catch (error) {
        logger.warn("Failed to release calendar invitation reply", { error });
      }
    },
  };
}

/** Records a response sent some other way, through the connected calendar,
 * so an earlier emailed answer cannot later suppress a change back to it. */
export async function recordInvitationReply(
  reply: InvitationReply,
  logger: Logger,
) {
  if (!isRedisConfigured()) return;
  const key = getKey(reply);
  try {
    await redis.set(key, reply.response, { ex: REPLY_SENT_TTL_SECONDS });
  } catch (error) {
    logger.warn("Failed to record calendar invitation reply", { error });
    await clearInvitationReply(key, logger);
  }
}

async function clearInvitationReply(key: string, logger: Logger) {
  try {
    await redis.del(key);
  } catch (error) {
    logger.warn("Failed to clear calendar invitation reply", { error });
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
