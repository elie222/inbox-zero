import { createHash } from "node:crypto";
import { TZDate } from "@date-fns/tz";
import { isValidTimeZone } from "@inboxzero/scheduling";
import { addMinutes, format } from "date-fns";
import { aiExtractCalendarEvent } from "@/utils/ai/calendar/extract-event";
import {
  normalizeEventGuests,
  parseEventTime,
} from "@/utils/calendar/create-event";
import type { EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import { getEmailForLLM } from "@/utils/get-email-from-message";
import { internalDateToDate } from "@/utils/date";
import type { Logger } from "@/utils/logger";
import { assertHasAiAccess } from "@/utils/premium/limits";
import { redis } from "@/utils/redis";
import { getAccountTimezone } from "@/utils/timezone";
import { getEmailAccountWithAi } from "@/utils/user/get";

// The editable event B proposes for an open conversation. The model reads the
// conversation once: the result is cached by the exact messages it saw, so
// pressing B again on the same conversation does not send it to the model
// twice. Nothing is written to a calendar here.

const CACHE_PREFIX = "calendar-event-draft";
const CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_DURATION_MINUTES = 30;
const LOCAL_FORMAT = "yyyy-MM-dd'T'HH:mm";

export type CalendarEventDraft = {
  title: string;
  /** Wall-clock start in timeZone, YYYY-MM-DDTHH:mm, ready for a date-time field. */
  start: string;
  end: string;
  timeZone: string;
  location: string | null;
  description: string | null;
  attendees: { email: string; name?: string }[];
  /** False when the conversation named no time and the start is a placeholder. */
  timeFound: boolean;
};

export type CalendarEventDraftResult = CalendarEventDraft & {
  cached: boolean;
  /** The start is before now: an old email, or a date read wrongly. */
  startsInPast: boolean;
};

export async function draftCalendarEventFromMessages({
  emailAccountId,
  emailProvider,
  messageIds,
  logger,
  now = new Date(),
}: {
  emailAccountId: string;
  emailProvider: EmailProvider;
  messageIds: string[];
  logger: Logger;
  now?: Date;
}): Promise<CalendarEventDraftResult> {
  if (!messageIds.length) throw new SafeError("Open a conversation first.");

  const emailAccount = await getEmailAccountWithAi({ emailAccountId });
  if (!emailAccount) throw new SafeError("Email account not found");
  await assertHasAiAccess({
    userId: emailAccount.userId,
    hasUserApiKey: !!emailAccount.user.aiApiKey,
  });

  const cacheKey = getCacheKey(emailAccountId, messageIds);
  const cached = await readCache(cacheKey, logger);
  if (cached)
    return { ...cached, cached: true, startsInPast: startsInPast(cached, now) };

  const messages = await emailProvider.getMessagesBatch(messageIds);
  if (!messages.length) throw new SafeError("Email not found");
  const ordered = [...messages].sort(
    (a, b) =>
      internalDateToDate(a.internalDate).getTime() -
      internalDateToDate(b.internalDate).getTime(),
  );

  const timezone = getAccountTimezone(emailAccount.timezone);
  const extracted = await aiExtractCalendarEvent({
    emailAccount,
    messages: ordered.map((message) =>
      getEmailForLLM(message, { maxLength: 4000, extractReply: true }),
    ),
    timezone,
    now,
  });

  const draft = normalizeExtractedEvent({
    extracted,
    fallbackTimeZone: timezone,
    ownEmail: emailAccount.email,
    now,
  });
  await writeCache(cacheKey, draft, logger);
  return { ...draft, cached: false, startsInPast: startsInPast(draft, now) };
}

/**
 * Whether the proposed start is already over. Worked out on every request,
 * not cached, so a draft read again days later is still flagged.
 */
export function startsInPast(
  draft: Pick<CalendarEventDraft, "start" | "timeZone">,
  now: Date,
) {
  const start = tryParse(draft.start, draft.timeZone);
  return !!start && start.getTime() < now.getTime();
}

/**
 * Makes the model's answer safe to show: a real time zone, a start that
 * parses, an end after the start, and guests that are addresses other than
 * the user's own.
 */
export function normalizeExtractedEvent({
  extracted,
  fallbackTimeZone,
  ownEmail,
  now,
}: {
  extracted: {
    title: string;
    start: string;
    end: string;
    timeZone: string;
    location: string | null;
    description: string | null;
    attendees: { email: string; name: string | null }[];
    timeFound: boolean;
  };
  fallbackTimeZone: string;
  ownEmail: string;
  now: Date;
}): CalendarEventDraft {
  const timeZone = isValidTimeZone(extracted.timeZone)
    ? extracted.timeZone
    : fallbackTimeZone;

  let timeFound = extracted.timeFound;
  let start = tryParse(extracted.start, timeZone);
  if (!start) {
    timeFound = false;
    start = nextFullHour(now);
  }
  let end = tryParse(extracted.end, timeZone);
  if (!end || end <= start) end = addMinutes(start, DEFAULT_DURATION_MINUTES);

  return {
    title: extracted.title.trim().slice(0, 200) || "Meeting",
    start: format(new TZDate(start, timeZone), LOCAL_FORMAT),
    end: format(new TZDate(end, timeZone), LOCAL_FORMAT),
    timeZone,
    location: extracted.location?.trim() || null,
    description: extracted.description?.trim() || null,
    attendees: normalizeEventGuests(extracted.attendees, ownEmail),
    timeFound,
  };
}

function tryParse(value: string, timeZone: string) {
  try {
    return parseEventTime(value, timeZone);
  } catch {
    return null;
  }
}

function nextFullHour(now: Date) {
  const next = new Date(now.getTime());
  next.setUTCMinutes(0, 0, 0);
  return addMinutes(next, 60);
}

function getCacheKey(emailAccountId: string, messageIds: string[]) {
  const hash = createHash("sha256")
    .update([...messageIds].sort().join(","))
    .digest("hex");
  return `${CACHE_PREFIX}:${emailAccountId}:${hash}`;
}

// The cache saves model calls; without Redis the draft is still made.
async function readCache(key: string, logger: Logger) {
  try {
    return await redis.get<CalendarEventDraft>(key);
  } catch (error) {
    logger.warn("Could not read cached event draft", { error });
    return null;
  }
}

async function writeCache(
  key: string,
  draft: CalendarEventDraft,
  logger: Logger,
) {
  try {
    await redis.set(key, draft, { ex: CACHE_TTL_SECONDS });
  } catch (error) {
    logger.warn("Could not cache event draft", { error });
  }
}
