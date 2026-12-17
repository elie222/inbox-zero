import { CALENDAR_INVITATION_LIMITS } from "@/utils/calendar/invitations/constants";
import type { gmail_v1 } from "@googleapis/gmail";
import {
  type MessageWithPayload,
  type ParsedMessage,
  type ThreadWithPayloadMessages,
  isDefined,
} from "@/utils/types";
import { getBatchWithRetry } from "@/utils/gmail/batch-with-retry";
import { getSearchTermForSender } from "@/utils/email";
import { getAccessTokenFromClient } from "@/utils/gmail/client";
import { GmailLabel } from "@/utils/gmail/label";
import { isIgnoredSender } from "@/utils/filter-ignored-senders";
import parse from "gmail-api-parse-message";
import { withGmailRetry } from "@/utils/gmail/retry";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";
import {
  extractHtmlContentIds,
  isEmbeddedInlineAttachment,
} from "@/utils/attachments/inline";
import { getEmbeddedGmailAttachmentDescriptors } from "./attachment";
import { gmailMessageBodies } from "./message-bodies";

const MAX_WHOLE_RAW_MESSAGE_BYTES = 10_000_000;

export function parseMessage(
  message: MessageWithPayload,
  options?: { includeCalendarContent?: boolean },
): ParsedMessage & { subject: string; date: string } {
  // gmail-api-parse-message decodes every text part and keeps only the last.
  // Hide the text first so that decode does not run twice.
  const textBodies = collectTextBodies(message.payload);
  const hiddenText: { body: gmail_v1.Schema$MessagePartBody; data: string }[] =
    [];
  let parsed: ParsedMessage;
  try {
    for (const body of textBodies) {
      const data = body.data;
      if (!data) continue;
      hiddenText.push({ body, data });
      body.data = undefined;
    }
    parsed = parse(message) as ParsedMessage;
  } finally {
    restoreTextBodies(hiddenText);
  }
  if (message.payload) {
    const bodies = gmailMessageBodies(message.payload, message.snippet);
    parsed.textHtml = bodies.html;
    parsed.textPlain = bodies.plain;
  }
  const calendarParts = getCalendarParts(message.payload);
  const calendarData =
    calendarParts.length === 1 ? calendarParts[0].body?.data : undefined;
  const parts = [
    ...(parsed.attachments ?? []),
    ...(parsed.inline ?? []),
  ].filter((part) => part.attachmentId);
  parts.push(...getEmbeddedGmailAttachmentDescriptors(message.payload));
  let htmlContentIds: Set<string> | undefined;
  const isInline = (
    attachment: NonNullable<ParsedMessage["attachments"]>[number],
  ) => {
    const inline = hasInlineDisposition(attachment);
    if (!inline) return false;
    if (!htmlContentIds && parsed.textHtml) {
      htmlContentIds = extractHtmlContentIds(parsed.textHtml);
    }
    return isEmbeddedInlineAttachment({
      inline,
      mimeType: attachment.mimeType,
      contentId: attachment.headers["content-id"],
      html: parsed.textHtml,
      text: parsed.textPlain,
      htmlContentIds,
    });
  };
  const inlineAttachments = parts.filter(isInline);
  const attachments = parts
    .filter((attachment) => !isInline(attachment))
    .map((attachment) => {
      if (
        !attachment.headers["content-disposition"] &&
        attachment.headers["content-id"]
      ) {
        return {
          ...attachment,
          headers: {
            ...attachment.headers,
            "content-disposition": "inline",
          },
        };
      }
      return attachment;
    });

  return {
    ...parsed,
    isMeetingInvitation: calendarParts.length
      ? calendarParts.length === 1
      : undefined,
    calendarContent:
      options?.includeCalendarContent &&
      calendarData &&
      calendarData.length <= CALENDAR_INVITATION_LIMITS.encoded
        ? Buffer.from(calendarData, "base64").toString("utf8")
        : undefined,
    attachments: attachments.length ? attachments : undefined,
    // Metadata-format messages carry no parts, only the top-level MIME type.
    hasAttachment:
      attachments.length > 0 ||
      (!message.payload?.parts &&
        message.payload?.mimeType === "multipart/mixed"),
    subject: parsed.headers?.subject || "",
    date: parsed.headers?.date || "",
    inline: inlineAttachments,
    // gmail-api-parse-message converts internalDate to a number, but our type expects string
    internalDate:
      parsed.internalDate != null ? String(parsed.internalDate) : null,
  };
}

export function parseMessages(
  thread: ThreadWithPayloadMessages,
  {
    withoutIgnoredSenders,
    withoutDrafts,
  }: {
    withoutIgnoredSenders?: boolean;
    withoutDrafts?: boolean;
  } = {},
) {
  const messages =
    thread.messages?.map((message: MessageWithPayload) =>
      parseMessage(message),
    ) || [];

  if (withoutIgnoredSenders || withoutDrafts) {
    const filteredMessages = messages.filter((message) => {
      if (
        withoutIgnoredSenders &&
        message.headers &&
        isIgnoredSender(message.headers.from)
      )
        return false;
      if (withoutDrafts && message.labelIds?.includes(GmailLabel.DRAFT))
        return false;
      return true;
    });
    return filteredMessages;
  }

  return messages;
}

export async function getMessage(
  messageId: string,
  gmail: gmail_v1.Gmail,
  format?: "full" | "metadata",
): Promise<MessageWithPayload> {
  return withGmailRetry(async () => {
    const message = await gmail.users.messages.get({
      userId: "me",
      id: messageId,
      format,
    });

    return message.data as MessageWithPayload;
  });
}

/** The message exactly as the server stores it, headers and MIME parts included. */
export async function getRawMessage(
  messageId: string,
  gmail: gmail_v1.Gmail,
): Promise<Buffer> {
  const message = await withGmailRetry(() =>
    gmail.users.messages.get({ userId: "me", id: messageId, format: "raw" }),
  );
  return Buffer.from(message.data.raw ?? "", "base64url");
}

/**
 * At most the first maxBytes of the message's raw source. Gmail returns the
 * source only whole, so the stored size is read first and a message too large
 * to hold in memory is refused before it is downloaded.
 */
export async function getRawMessagePrefix(
  messageId: string,
  maxBytes: number,
  gmail: gmail_v1.Gmail,
) {
  const { data } = await withGmailRetry(() =>
    gmail.users.messages.get({
      userId: "me",
      id: messageId,
      format: "minimal",
      fields: "sizeEstimate",
    }),
  );
  if ((data.sizeEstimate ?? 0) > MAX_WHOLE_RAW_MESSAGE_BYTES)
    throw new SafeError(
      `This message is about ${Math.ceil((data.sizeEstimate ?? 0) / 1_000_000)} MB. Gmail returns a message's source only whole, so sources larger than ${MAX_WHOLE_RAW_MESSAGE_BYTES / 1_000_000} MB cannot be read.`,
    );
  const source = await getRawMessage(messageId, gmail);
  return {
    source: source.subarray(0, maxBytes),
    sizeBytes: source.length,
    truncated: source.length > maxBytes,
  };
}

export async function getMessageByRfc822Id(
  rfc822MessageId: string,
  gmail: gmail_v1.Gmail,
  logger: Logger,
) {
  // Search for message using RFC822 Message-ID header
  // Remove any < > brackets if present
  const cleanMessageId = rfc822MessageId.replace(/[<>]/g, "");

  const response = await withGmailRetry(() =>
    gmail.users.messages.list({
      userId: "me",
      q: `rfc822msgid:${cleanMessageId}`,
      maxResults: 1,
    }),
  );

  const message = response.data.messages?.[0];
  if (!message?.id) {
    logger.trace("No message found for RFC822 Message-ID", {
      rfc822MessageId,
    });
    return null;
  }

  return getMessage(message.id, gmail);
}

export async function getMessagesBatch({
  messageIds,
  accessToken,
  batchUrl,
  retryCount = 0,
  logger,
}: {
  messageIds: string[];
  accessToken: string;
  batchUrl?: string;
  retryCount?: number;
  logger: Logger;
}): Promise<ParsedMessage[]> {
  if (messageIds.length > 100) throw new Error("Too many messages. Max 100");

  return getBatchWithRetry<MessageWithPayload, ParsedMessage>({
    ids: messageIds,
    endpoint: "/gmail/v1/users/me/messages",
    accessToken,
    batchUrl,
    parse: (message) => parseMessage(message),
    retryCount,
    logger,
  });
}

async function findPreviousEmailsWithSender(
  gmail: gmail_v1.Gmail,
  options: {
    sender: string;
    dateInSeconds: number;
  },
) {
  const beforeTimestamp = Math.floor(options.dateInSeconds);
  const query = `(from:${options.sender} OR to:${options.sender}) before:${beforeTimestamp}`;

  const response = await getMessages(gmail, {
    query,
    maxResults: 4,
  });

  return response.messages || [];
}

async function hasPreviousCommunicationWithSender(
  gmail: gmail_v1.Gmail,
  options: { from: string; date: Date; messageId: string },
) {
  const previousEmails = await findPreviousEmailsWithSender(gmail, {
    sender: options.from,
    dateInSeconds: +new Date(options.date) / 1000,
  });
  // Ignore the current email
  const hasPreviousEmail = !!previousEmails?.find(
    (p) => p.id !== options.messageId,
  );

  return hasPreviousEmail;
}

export async function hasPreviousCommunicationsWithSenderOrDomain(
  gmail: gmail_v1.Gmail,
  options: { from: string; date: Date; messageId: string },
) {
  const searchTerm = getSearchTermForSender(options.from);

  return hasPreviousCommunicationWithSender(gmail, {
    ...options,
    from: searchTerm,
  });
}

// List of messages.
// Note that each message resource contains only an id and a threadId.
// Additional message details can be fetched using the messages.get method.
// https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list
export async function getMessages(
  gmail: gmail_v1.Gmail,
  options: {
    query?: string;
    maxResults?: number;
    pageToken?: string;
    labelIds?: string[];
    includeSpamTrash?: boolean;
  },
): Promise<{
  messages: {
    id: string;
    threadId: string;
  }[];
  nextPageToken?: string;
}> {
  const messages = await withGmailRetry(() =>
    gmail.users.messages.list({
      userId: "me",
      maxResults: options.maxResults,
      q: options.query,
      pageToken: options.pageToken,
      labelIds: options.labelIds,
      includeSpamTrash: options.includeSpamTrash,
    }),
  );

  return {
    messages: messages.data.messages?.filter(isMessage) || [],
    nextPageToken: messages.data.nextPageToken || undefined,
  };
}

function isMessage(
  message: gmail_v1.Schema$Message,
): message is { id: string; threadId: string } {
  return !!message.id && !!message.threadId;
}

function hasInlineDisposition(
  attachment: NonNullable<ParsedMessage["attachments"]>[number],
) {
  const disposition = attachment.headers["content-disposition"]
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  return (
    disposition === "inline" ||
    (!disposition && Boolean(attachment.headers["content-id"]))
  );
}

export async function queryBatchMessages(
  gmail: gmail_v1.Gmail,
  options: {
    query?: string;
    maxResults?: number;
    pageToken?: string;
    logger: Logger;
  },
) {
  const { query, pageToken } = options;
  const { logger } = options;

  const MAX_RESULTS = 20;

  const maxResults = Math.min(options.maxResults || MAX_RESULTS, MAX_RESULTS);

  if (options.maxResults && options.maxResults > MAX_RESULTS) {
    logger.warn(
      "Max results is greater than 20, which will cause rate limiting",
      {
        maxResults,
      },
    );
  }

  const accessToken = getAccessTokenFromClient(gmail);

  const messages = await getMessages(gmail, { query, maxResults, pageToken });
  if (!messages.messages) return { messages: [], nextPageToken: undefined };
  const messageIds = messages.messages.map((m) => m.id).filter(isDefined);
  return {
    messages:
      (await getMessagesBatch({
        messageIds,
        accessToken,
        logger,
      })) || [],
    nextPageToken: messages.nextPageToken,
  };
}

export async function getSentMessages(
  gmail: gmail_v1.Gmail,
  logger: Logger,
  maxResults = 20,
) {
  const messages = await queryBatchMessages(gmail, {
    query: "label:sent",
    maxResults,
    logger,
  });
  return messages.messages;
}

function collectTextBodies(part?: gmail_v1.Schema$MessagePart | null) {
  const bodies: gmail_v1.Schema$MessagePartBody[] = [];
  const visit = (current?: gmail_v1.Schema$MessagePart | null) => {
    if (!current) return;
    const mime = current.mimeType?.toLowerCase() ?? "";
    if (
      current.body?.data &&
      (mime.includes("text/html") || mime.includes("text/plain"))
    ) {
      bodies.push(current.body);
    }
    current.parts?.forEach(visit);
  };
  visit(part);
  return bodies;
}

function restoreTextBodies(
  hidden: { body: gmail_v1.Schema$MessagePartBody; data: string }[],
) {
  for (const item of hidden) item.body.data = item.data;
}

function getCalendarParts(
  part: gmail_v1.Schema$MessagePart | undefined,
): gmail_v1.Schema$MessagePart[] {
  if (!part) return [];
  const parts = part.mimeType?.toLowerCase() === "text/calendar" ? [part] : [];
  for (const child of part.parts ?? []) {
    parts.push(...getCalendarParts(child));
    if (parts.length > 1) break;
  }
  return parts;
}
