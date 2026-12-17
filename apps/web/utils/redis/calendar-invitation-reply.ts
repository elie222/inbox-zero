import { randomUUID } from "node:crypto";
import { env } from "@/env";
import type { Logger } from "@/utils/logger";
import { redis } from "@/utils/redis";

// Long enough to cover a client retrying a call whose answer it lost, short
// enough that a later change of mind can be sent again.
const REPLY_SENT_TTL_SECONDS = 24 * 60 * 60;
// A send whose process stopped before it finished holds back retries of the
// same answer only this long.
const REPLY_PENDING_TTL_SECONDS = 5 * 60;

// The key holds "sent:<attempt>:<response>" or, while an attempt is emailing,
// "pending:<attempt>:<response>:<deadline>:<response last sent, or empty>",
// where the deadline (milliseconds since 1970) is when the record of the
// answer last sent would have expired. Each attempt has its own ID, so it only
// ever settles or releases its own claim. An answer given through the
// calendar is kept as "calendar::<response>": it stops an earlier emailed
// answer from counting as the latest, but never stands in for an email.
//
// A claim whose process stops mid-send expires with the answer last sent:
// that send may or may not have reached the organiser, so after it any answer
// is emailed again rather than reported as sent.

// Returns 1 when this answer was sent, 2 while another attempt is sending it,
// and 0 when this attempt claimed it.
const CLAIM_SCRIPT = `-- claim
local current = redis.call("GET", KEYS[1]) or ""
local state, _, response = string.match(current, "^(%a+):([^:]*):([^:]*)")
if response == ARGV[2] then
  if state == "sent" then return 1 end
  if state == "pending" then return 2 end
end
local lastSent, deadline = "", ""
if state == "sent" then
  local ttl = redis.call("PTTL", KEYS[1])
  if ttl > 0 then
    lastSent = response
    deadline = string.format("%.0f", tonumber(ARGV[4]) + ttl)
  end
end
if state == "pending" then
  deadline, lastSent = string.match(current, "^pending:[^:]*:[^:]*:([^:]*):(.*)$")
  deadline = deadline or ""
  lastSent = lastSent or ""
end
redis.call("SET", KEYS[1], "pending:" .. ARGV[1] .. ":" .. ARGV[2] .. ":" .. deadline .. ":" .. lastSent, "EX", ARGV[3])
return 0
`;

// When a later attempt is still sending, its answer will be the organiser's
// last if it succeeds, so it keeps the key. This send becomes that claim's
// answer last sent, which its release puts back if it fails. Otherwise this
// one is the last.
const MARK_SENT_SCRIPT = `-- mark sent
local current = redis.call("GET", KEYS[1]) or ""
local state, attempt, response = string.match(current, "^(%a+):([^:]*):([^:]*)")
if state == "pending" and attempt ~= ARGV[1] then
  local deadline = string.format("%.0f", tonumber(ARGV[4]) + tonumber(ARGV[3]) * 1000)
  redis.call("SET", KEYS[1], "pending:" .. attempt .. ":" .. response .. ":" .. deadline .. ":" .. ARGV[2], "KEEPTTL")
  return 0
end
redis.call("SET", KEYS[1], "sent:" .. ARGV[1] .. ":" .. ARGV[2], "EX", ARGV[3])
return 1
`;

// Puts back the answer last sent until its original deadline, but only while
// this attempt's claim holds.
const RELEASE_SCRIPT = `-- release
local current = redis.call("GET", KEYS[1]) or ""
local attempt, deadline, lastSent = string.match(current, "^pending:([^:]*):[^:]*:([^:]*):(.*)$")
if attempt ~= ARGV[1] then return 0 end
local remaining = (tonumber(deadline) or 0) - tonumber(ARGV[2])
if lastSent == "" or remaining <= 0 then return redis.call("DEL", KEYS[1]) end
redis.call("SET", KEYS[1], "sent::" .. lastSent, "PX", string.format("%.0f", remaining))
return 1
`;

type InvitationReply = {
  emailAccountId: string;
  messageId: string;
  response: string;
};

type InvitationReplyClaim =
  | { status: "sent" }
  | { status: "pending" }
  | {
      status: "claimed";
      markSent: () => Promise<void>;
      release: () => Promise<void>;
    };

/** Claims emailing this response to the organiser of this invitation email.
 * "sent": the same answer already went out. "pending": another call is
 * emailing it now, so this one should retry later. "claimed": this call
 * sends, then calls markSent, or release when the send fails. A changed
 * answer (accept, decline, accept) is claimed again. Without Redis, or when
 * it fails, every call may send. */
export async function claimInvitationReply(
  reply: InvitationReply,
  logger: Logger,
): Promise<InvitationReplyClaim> {
  const unguarded: InvitationReplyClaim = {
    status: "claimed",
    markSent: async () => {},
    release: async () => {},
  };
  if (!isRedisConfigured()) return unguarded;
  const key = getKey(reply);
  const attempt = randomUUID();
  let result: unknown;
  try {
    result = await redis.eval(
      CLAIM_SCRIPT,
      [key],
      [
        attempt,
        reply.response,
        String(REPLY_PENDING_TTL_SECONDS),
        String(Date.now()),
      ],
    );
  } catch (error) {
    logger.warn("Failed to claim calendar invitation reply", { error });
    // The key may still hold an earlier answer, which would later suppress
    // that answer as already sent although this one went out after it.
    await clearInvitationReply(key, logger);
    return unguarded;
  }
  if (result === 1) return { status: "sent" };
  if (result === 2) return { status: "pending" };
  return {
    status: "claimed",
    markSent: () =>
      runScript(
        MARK_SENT_SCRIPT,
        key,
        [
          attempt,
          reply.response,
          String(REPLY_SENT_TTL_SECONDS),
          String(Date.now()),
        ],
        logger,
      ),
    release: () =>
      runScript(RELEASE_SCRIPT, key, [attempt, String(Date.now())], logger),
  };
}

/** Records a response sent some other way, through the connected calendar,
 * so an earlier emailed answer cannot later suppress a change back to it. It
 * never counts as an emailed answer: the same answer asked for by email later
 * is emailed. */
export async function recordInvitationReply(
  reply: InvitationReply,
  logger: Logger,
) {
  if (!isRedisConfigured()) return;
  const key = getKey(reply);
  try {
    await redis.set(key, `calendar::${reply.response}`, {
      ex: REPLY_SENT_TTL_SECONDS,
    });
  } catch (error) {
    logger.warn("Failed to record calendar invitation reply", { error });
    await clearInvitationReply(key, logger);
  }
}

async function runScript(
  script: string,
  key: string,
  args: string[],
  logger: Logger,
) {
  try {
    await redis.eval(script, [key], args);
  } catch (error) {
    // A claim left pending expires on its own, after which retries send.
    logger.warn("Failed to settle calendar invitation reply", { error });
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
