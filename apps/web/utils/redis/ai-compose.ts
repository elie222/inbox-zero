import { createHash } from "node:crypto";
import { z } from "zod";
import { redis } from "@/utils/redis";

// Results of the composer's AI features, kept so the same message or the same
// request is never sent to the model twice.

const INSTANT_REPLIES_TTL_SECONDS = 60 * 60 * 24 * 14;
const WRITE_WITH_AI_TTL_SECONDS = 60 * 60 * 24;

const cachedInstantRepliesSchema = z.object({
  needsReply: z.boolean(),
  suggestions: z.array(z.string()),
});

export type CachedInstantReplies = z.infer<typeof cachedInstantRepliesSchema>;

export async function getCachedInstantReplies({
  emailAccountId,
  messageId,
}: {
  emailAccountId: string;
  messageId: string;
}): Promise<CachedInstantReplies | null> {
  const cached = await redis.get<unknown>(
    instantRepliesKey(emailAccountId, messageId),
  );
  return parseCached(cached, cachedInstantRepliesSchema);
}

export async function saveInstantReplies({
  emailAccountId,
  messageId,
  value,
}: {
  emailAccountId: string;
  messageId: string;
  value: CachedInstantReplies;
}) {
  return redis.set(
    instantRepliesKey(emailAccountId, messageId),
    JSON.stringify(value),
    { ex: INSTANT_REPLIES_TTL_SECONDS },
  );
}

export async function getCachedWriteWithAi({
  emailAccountId,
  request,
}: {
  emailAccountId: string;
  request: unknown;
}): Promise<string | null> {
  const cached = await redis.get<unknown>(
    writeWithAiKey(emailAccountId, request),
  );
  return parseCached(cached, z.object({ text: z.string() }))?.text ?? null;
}

export async function saveWriteWithAi({
  emailAccountId,
  request,
  text,
}: {
  emailAccountId: string;
  request: unknown;
  text: string;
}) {
  return redis.set(
    writeWithAiKey(emailAccountId, request),
    JSON.stringify({ text }),
    { ex: WRITE_WITH_AI_TTL_SECONDS },
  );
}

export function instantRepliesKey(emailAccountId: string, messageId: string) {
  return `instant-replies:${emailAccountId}:${messageId}`;
}

export function writeWithAiKey(emailAccountId: string, request: unknown) {
  const digest = createHash("sha256")
    .update(JSON.stringify(request))
    .digest("hex");
  return `write-with-ai:${emailAccountId}:${digest}`;
}

// Upstash returns stored JSON already parsed; other clients return the string.
function parseCached<T>(cached: unknown, schema: z.ZodType<T>): T | null {
  if (cached == null) return null;
  let value = cached;
  if (typeof cached === "string") {
    try {
      value = JSON.parse(cached);
    } catch {
      return null;
    }
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
