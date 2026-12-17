import { MailNotificationMode } from "@/generated/prisma/enums";
import type { RunRulesResult } from "@/utils/ai/choose-rule/run-rules";
import { extractEmailAddress, extractNameFromEmail } from "@/utils/email";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import type { EmailProvider } from "@/utils/email/types";
import { decodeSnippet } from "@/utils/gmail/decode";
import { emailToContent } from "@/utils/mail";
import type { Logger } from "@/utils/logger";
import { sendMobilePushNotification } from "@/utils/mobile-push";
import {
  decideNewMailNotification,
  decidesOnCurrentMessage,
  effectiveNotificationMode,
  isHighPriorityOutcome,
  type NewMailNotificationKind,
} from "@/utils/notifications/new-mail-notification";
import { getNotificationDecisionSettings } from "@/utils/notifications/notification-settings";
import { truncate } from "@/utils/string";
import type { ParsedMessage } from "@/utils/types";

const TO_REPLY_MAX_AGE_MS = 15 * 60 * 1000;

/** Sends the push for high-priority mail, whatever the account's mode. */
export async function sendToReplyPushNotification({
  emailAccountId,
  userId,
  message,
  results,
  logger,
  now = new Date(),
}: {
  emailAccountId: string;
  userId: string;
  message: ParsedMessage;
  results: RunRulesResult[];
  logger: Logger;
  now?: Date;
}) {
  if (!isFreshMessage(message, now) || !isHighPriorityOutcome(results)) return;
  await pushNewMail({
    emailAccountId,
    userId,
    message,
    kind: "to_reply",
    logger,
  });
}

/**
 * The push for one new message, following the account's notification mode
 * (Superhuman's All, High priority, Split or Off). `results` is empty when no
 * rules ran, which only High priority depends on.
 */
export async function sendNewMailPushNotification({
  emailAccountId,
  userId,
  message,
  results,
  provider,
  logger,
  now = new Date(),
}: {
  emailAccountId: string;
  userId: string;
  message: ParsedMessage;
  results: RunRulesResult[];
  provider: Pick<EmailProvider, "getMessage">;
  logger: Logger;
  now?: Date;
}) {
  if (!isFreshMessage(message, now)) return;

  try {
    const settings = await getNotificationDecisionSettings(emailAccountId);
    const mode = effectiveNotificationMode(settings.mode, "push");
    const { notifySplits } = settings;
    if (mode === MailNotificationMode.OFF) return;

    // Rules may have labelled or archived the message since it was read; All
    // and Split decide on where the mail is now.
    const current =
      decidesOnCurrentMessage(mode) &&
      results.some((result) => result.actionItems?.length)
        ? await provider.getMessage(message.id).catch(() => message)
        : message;

    const kind = decideNewMailNotification({
      mode,
      notifySplits,
      message: current,
      results,
      now,
    });
    if (!kind) return;
    await pushNewMail({ emailAccountId, userId, message, kind, logger });
  } catch (error) {
    logger.warn("New mail push notification processing failed", { error });
  }
}

function isFreshMessage(message: ParsedMessage, now: Date) {
  const receivedAt = getMessageTimestamp(message);
  return (
    !!message.threadId &&
    receivedAt > 0 &&
    receivedAt >= now.getTime() - TO_REPLY_MAX_AGE_MS &&
    receivedAt <= now.getTime()
  );
}

async function pushNewMail({
  emailAccountId,
  userId,
  message,
  kind,
  logger,
}: {
  emailAccountId: string;
  userId: string;
  message: ParsedMessage;
  kind: NewMailNotificationKind;
  logger: Logger;
}) {
  try {
    const subject = truncate(message.subject.trim() || "(no subject)", 200);
    const preview = pushPreviewText(message);
    await sendMobilePushNotification({
      userId,
      // One alert per message, whichever path sends it first.
      deduplicationKey: `to-reply:${emailAccountId}:${message.id}`,
      notification: {
        title: truncate(
          extractNameFromEmail(message.headers.from).trim() ||
            extractEmailAddress(message.headers.from),
          100,
        ),
        ...(preview ? { subtitle: subject, body: preview } : { body: subject }),
        sound: "default",
        data: {
          threadId: message.threadId,
          emailAccountId,
          messageId: message.id,
          type: kind,
        },
      },
      logger,
    });
  } catch (error) {
    logger.warn("To Reply push notification processing failed", { error });
  }
}

function pushPreviewText(message: ParsedMessage) {
  const content = emailToContent(
    { ...message, snippet: decodeSnippet(message.snippet) },
    { extractReply: true, maxLength: 0 },
  );
  return truncate(content.replace(/\s+/g, " ").trim(), 200);
}
