import type { gmail_v1 } from "@googleapis/gmail";
import MailComposer from "nodemailer/lib/mail-composer";
import type Mail from "nodemailer/lib/mailer";
import type { Attachment } from "nodemailer/lib/mailer";
import type { SendEmailBody, WithMailerAttachments } from "@/utils/types/mail";
import { convertOutgoingEmailHtmlToText } from "@/utils/mail";
import {
  forwardEmailHtml,
  forwardEmailSubject,
  forwardEmailText,
} from "@/utils/gmail/forward";
import type { ParsedMessage } from "@/utils/types";
import { createReplyContent } from "@/utils/gmail/reply";
import { getReplyToTarget } from "@/utils/email";
import { renderReplyBodyHtml } from "@/utils/email/reply-body-html";
import { formatReplyQuotedHeader } from "@/utils/email/reply-quote";
import type { EmailForAction } from "@/utils/ai/types";
import { createScopedLogger, type Logger } from "@/utils/logger";
import {
  extractErrorInfo,
  withGmailNonIdempotentWriteRetry,
  withGmailRetry,
} from "@/utils/gmail/retry";
import {
  buildReplyAllRecipients,
  formatCcList,
  mergeAndDedupeRecipients,
} from "@/utils/email/reply-all";
import { formatReplySubject } from "@/utils/email/subject";
import { buildThreadingHeaders } from "@/utils/email/threading";
import { ensureEmailSendingEnabled } from "@/utils/mail";
import { getMessage } from "@/utils/gmail/message";
import {
  getGmailAttachment,
  getGmailMessageAttachments,
} from "@/utils/gmail/attachment";
import { getDraftIdForMessage } from "@/utils/gmail/draft";
import { SafeError } from "@/utils/error";
import { GmailLabel } from "@/utils/gmail/label";
import { textToHtmlParagraphs } from "@/utils/string";
import {
  buildQuotedPlainText,
  quotePlainTextContent,
} from "@/utils/email/quoted-plain-text";

const logger = createScopedLogger("gmail/mail");

type MailSendEmailBody = WithMailerAttachments<SendEmailBody>;

const encodeMessage = (message: Buffer) =>
  Buffer.from(message)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export async function buildMailMessage(options: Mail.Options) {
  const mailComposer = new MailComposer(options);
  const compiledMessage = mailComposer.compile();
  compiledMessage.keepBcc = true;
  return compiledMessage.build();
}

export const createMail = async (options: Mail.Options) =>
  encodeMessage(await buildMailMessage(options));

const createRawMailMessage = async ({
  to,
  from,
  cc,
  bcc,
  replyTo,
  subject,
  messageHtml,
  messageText,
  attachments,
  replyToEmail,
}: Omit<SendEmailBody, "attachments"> & {
  attachments?: Attachment[];
  messageText: string;
}) => {
  return await createMail({
    from,
    to,
    cc,
    bcc,
    replyTo,
    subject,
    alternatives: [
      {
        contentType: "text/plain; charset=UTF-8",
        content: messageText,
      },
      {
        contentType: "text/html; charset=UTF-8",
        content: messageHtml,
      },
    ],
    attachments,
    // https://datatracker.ietf.org/doc/html/rfc2822#appendix-A.2
    ...buildThreadingHeaders({
      headerMessageId: replyToEmail?.headerMessageId || "",
      references: replyToEmail?.references,
    }),
    headers: { "X-Mailer": "Inbox Zero Web" },
  });
};

// https://developers.google.com/gmail/api/guides/sending
// https://www.labnol.org/google-api-service-account-220405
export async function sendEmailWithHtml(
  gmail: gmail_v1.Gmail,
  body: MailSendEmailBody,
  sendLogger: Logger = logger,
) {
  ensureEmailSendingEnabled();

  let messageText: string;

  try {
    messageText = convertOutgoingEmailHtmlToText(body.messageHtml);
  } catch (error) {
    sendLogger.error("Error converting email html to text", { error });
    messageText = stripHtmlTagsForPlainText(body.messageHtml).trim();
  }

  const forwardedAttachments = body.replyToEmail?.forwardedMessageId
    ? (await getForwardedMessage(gmail, body.replyToEmail.forwardedMessageId))
        .attachments
    : [];

  const raw = await createRawMailMessage({
    ...body,
    attachments: forwardedAttachments.length
      ? [...(body.attachments ?? []), ...forwardedAttachments]
      : body.attachments,
    messageText,
  });
  sendLogger.info("Prepared Gmail send", getGmailSendMetadata(raw, body));
  const { replyToEmail } = body;
  if (replyToEmail?.messageId) {
    const message = await getMessage(
      replyToEmail.messageId,
      gmail,
      "metadata",
    ).catch((error: unknown) => {
      if (extractErrorInfo(error).status === 404) {
        sendLogger.warn("Reply source disappeared before sending", {
          messageId: replyToEmail.messageId,
        });
        throw new SafeError(
          "The email or draft you were replying to is no longer available in Gmail. Check Sent before trying again.",
        );
      }
      throw error;
    });
    if (message.labelIds?.includes(GmailLabel.DRAFT)) {
      if (message.labelIds.includes(GmailLabel.SENT)) {
        throw new SafeError(
          "This draft is already marked as sent in Gmail. Check Sent before sending another copy.",
        );
      }
      const draftId = await getDraftIdForMessage(gmail, replyToEmail.messageId);
      if (!draftId) {
        throw new SafeError(
          "This draft is no longer available in Gmail. Check Sent before trying again.",
        );
      }

      // Sending the existing draft consumes it and applies edits in one request.
      return trackGmailSend("drafts.send", sendLogger, () =>
        gmail.users.drafts.send({
          userId: "me",
          requestBody: {
            id: draftId,
            message: { threadId: replyToEmail.threadId, raw },
          },
        }),
      );
    }
  }
  const result = await trackGmailSend("messages.send", sendLogger, () =>
    gmail.users.messages.send({
      userId: "me",
      requestBody: {
        threadId: body.replyToEmail ? body.replyToEmail.threadId : undefined,
        raw,
      },
    }),
  );
  return result;
}

export async function sendEmailWithPlainText(
  gmail: gmail_v1.Gmail,
  body: Omit<MailSendEmailBody, "messageHtml"> & { messageText: string },
) {
  const messageHtml = convertTextToHtmlParagraphs(body.messageText);
  return sendEmailWithHtml(gmail, { ...body, messageHtml });
}

export async function replyToEmail(
  gmail: gmail_v1.Gmail,
  message: Pick<
    ParsedMessage,
    "threadId" | "headers" | "textPlain" | "textHtml"
  >,
  reply: string,
  from?: string,
  options?: {
    replyTo?: string;
    cc?: string;
    bcc?: string;
    attachments?: Attachment[];
  },
) {
  ensureEmailSendingEnabled();

  const { html } = createReplyContent({
    textContent: reply,
    htmlContent: renderReplyBodyHtml(reply),
    message,
  });
  const messageText = buildReplyMessageText({
    textContent: reply,
    message,
  });

  // Only replying to the original sender
  const raw = await createRawMailMessage({
    to: getReplyToTarget(message.headers),
    from,
    cc: options?.cc,
    bcc: options?.bcc,
    replyTo: options?.replyTo,
    subject: formatReplySubject(message.headers.subject),
    messageText,
    messageHtml: html,
    attachments: options?.attachments,
    replyToEmail: {
      threadId: message.threadId,
      headerMessageId: message.headers["message-id"] || "",
      references: message.headers.references,
    },
  });

  const result = await withGmailNonIdempotentWriteRetry(() =>
    gmail.users.messages.send({
      userId: "me",
      requestBody: {
        threadId: message.threadId,
        raw,
      },
    }),
  );

  return result;
}

export async function forwardEmail(
  gmail: gmail_v1.Gmail,
  message: ParsedMessage,
  options: {
    to: string;
    cc?: string;
    bcc?: string;
    content?: string;
    from?: string;
  },
) {
  ensureEmailSendingEnabled();

  if (!options.to?.trim()) {
    throw new Error(
      `Recipient address is required for forwarding email. Received: "${options.to}"`,
    );
  }

  const attachments = await Promise.all(
    [...(message.attachments ?? []), ...(message.inline ?? [])].map(
      async (attachment): Promise<Attachment> => {
        const attachmentData = await getGmailAttachment(
          gmail,
          message.id,
          attachment.attachmentId,
        );
        const contentId = attachment.headers["content-id"]
          ?.trim()
          .replace(/^<|>$/g, "");
        const disposition = attachment.headers["content-disposition"]
          ?.split(";")[0]
          .trim()
          .toLowerCase();
        return {
          cid: contentId || undefined,
          contentDisposition:
            disposition === "inline" || (!disposition && contentId)
              ? "inline"
              : "attachment",
          content: Buffer.from(attachmentData.data || "", "base64url"),
          contentType: attachment.mimeType,
          filename: attachment.filename,
        };
      },
    ),
  );

  const raw = await createRawMailMessage({
    to: options.to,
    from: options.from,
    cc: options.cc,
    bcc: options.bcc,
    subject: forwardEmailSubject(message.headers.subject),
    messageText: forwardEmailText({ content: options.content ?? "", message }),
    messageHtml: forwardEmailHtml({ content: options.content ?? "", message }),
    replyToEmail: {
      threadId: message.threadId || "",
      references: "",
      headerMessageId: "",
    },
    attachments,
  });

  const result = await withGmailNonIdempotentWriteRetry(() =>
    gmail.users.messages.send({
      userId: "me",
      requestBody: {
        threadId: message.threadId,
        raw,
      },
    }),
  );

  return result;
}

// Handles both replies and regular drafts. May want to split that out into two functions
export async function draftEmail(
  gmail: gmail_v1.Gmail,
  originalEmail: EmailForAction,
  args: {
    to?: string;
    from?: string;
    subject?: string;
    content: string;
    cc?: string;
    bcc?: string;
    attachments?: Attachment[];
  },
  userEmails: string | string[],
) {
  const { html } = createReplyContent({
    textContent: args.content,
    htmlContent: renderReplyBodyHtml(args.content),
    message: originalEmail,
  });
  const messageText = buildReplyMessageText({
    textContent: args.content,
    message: originalEmail,
  });

  const recipients = buildReplyAllRecipients(
    originalEmail.headers,
    args.to,
    userEmails,
  );

  // Merge CC from reply-all with CC from args
  const ccList = mergeAndDedupeRecipients(recipients.cc, args.cc);

  // Sanitize BCC
  const bccList = mergeAndDedupeRecipients([], args.bcc);

  const raw = await createRawMailMessage({
    to: recipients.to,
    from: args.from,
    cc: formatCcList(ccList),
    bcc: formatCcList(bccList),
    subject: args.subject || originalEmail.headers.subject,
    messageHtml: html,
    messageText,
    attachments: args.attachments,
    replyToEmail: {
      threadId: originalEmail.threadId,
      headerMessageId: originalEmail.headers["message-id"] || "",
      references: originalEmail.headers.references,
    },
  });

  const result = await createDraft(gmail, originalEmail.threadId, raw);

  return result;
}

async function createDraft(
  gmail: gmail_v1.Gmail,
  threadId: string,
  raw: string,
) {
  logger.info("Calling Gmail API to create draft");

  const result = await withGmailRetry(async () =>
    gmail.users.drafts.create({
      userId: "me",
      requestBody: {
        message: {
          threadId,
          raw,
        },
      },
    }),
  );

  logger.info("Gmail API draft.create response received", {
    draftId: result.data.id,
    messageId: result.data.message?.id,
  });

  return result;
}

export function convertTextToHtmlParagraphs(text?: string | null): string {
  if (!text) return "";

  return `<html><body>${textToHtmlParagraphs(text)}</body></html>`;
}

export function buildReplyMessageText({
  textContent,
  message,
}: {
  textContent?: string;
  message: Pick<ParsedMessage, "headers" | "textPlain">;
}) {
  return buildQuotedPlainText({
    textContent: renderReplyBodyAsPlainText(textContent),
    quotedHeader: formatReplyQuotedHeader(message.headers),
    quotedContent: quotePlainTextContent(message.textPlain),
  });
}

function renderReplyBodyAsPlainText(textContent?: string) {
  if (!textContent) return "";

  return convertOutgoingEmailHtmlToText(renderReplyBodyHtml(textContent));
}

export function stripHtmlTagsForPlainText(html: string) {
  let plainText = "";

  for (let index = 0; index < html.length; index++) {
    const char = html[index];
    if (char !== "<") {
      plainText += char;
      continue;
    }

    if (html.startsWith("<!--", index)) {
      const commentEnd = html.indexOf("-->", index + 4);
      if (commentEnd === -1) break;
      index = commentEnd + 2;
      continue;
    }

    const isClosingTag = html[index + 1] === "/";
    const tagStart = index + (isClosingTag ? 2 : 1);
    const tagName = readHtmlTagName(html, tagStart);
    if (!tagName) {
      plainText += char;
      continue;
    }

    const tagEnd = html.indexOf(">", tagStart + tagName.length);
    if (tagEnd === -1) {
      plainText += char;
      continue;
    }

    if (tagName === "br" || (isClosingTag && tagName === "p")) {
      plainText += "\n";
    }

    index = tagEnd;
  }

  return plainText;
}

function readHtmlTagName(value: string, start: number) {
  let tagName = "";

  for (let index = start; index < value.length; index++) {
    const char = value[index]?.toLowerCase();
    if (!char) break;

    const isTagNameChar =
      (char >= "a" && char <= "z") ||
      (tagName.length > 0 && char >= "0" && char <= "9");
    if (!isTagNameChar) break;

    tagName += char;
  }

  return tagName;
}

async function trackGmailSend<T>(
  gmailOperation: "messages.send" | "drafts.send",
  logger: Logger,
  send: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  logger.info("Gmail send request started", { gmailOperation });
  try {
    const result = await withGmailNonIdempotentWriteRetry(send, 5, { logger });
    logger.info("Gmail send request accepted", {
      gmailOperation,
      durationMs: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    const { status, googleErrorStatus } = extractErrorInfo(error);
    logger.warn("Gmail send request failed", {
      gmailOperation,
      durationMs: Date.now() - startedAt,
      status,
      googleErrorStatus,
    });
    throw error;
  }
}

/**
 * Graph carries a forward's files across on its own, but a Gmail send or
 * draft composes its own MIME, so the parts of the message being forwarded
 * have to be fetched and re-attached.
 */
export async function getForwardedMessage(
  gmail: gmail_v1.Gmail,
  forwardedMessageId: string,
): Promise<{ threadId?: string; attachments: Attachment[] }> {
  const message = await getMessage(forwardedMessageId, gmail).catch(
    (error: unknown) => {
      if (extractErrorInfo(error).status !== 404) throw error;
      throw new SafeError(
        "Reload the original message before forwarding. Its attachments could not be verified.",
      );
    },
  );

  // A part that fails to download fails the send: silently dropping one file
  // from a forward is worse than asking the user to try again.
  return {
    threadId: message.threadId ?? undefined,
    attachments: await getGmailMessageAttachments(
      gmail,
      forwardedMessageId,
      message.payload,
    ),
  };
}

function getGmailSendMetadata(raw: string, body: MailSendEmailBody) {
  const mime = Buffer.from(raw, "base64url");
  const headerEnd = mime.indexOf("\r\n\r\n");
  const mimeHeaders = mime
    .subarray(0, headerEnd < 0 ? mime.length : headerEnd)
    .toString("utf8");
  return {
    hasExplicitFrom: Boolean(body.from?.trim()),
    hasMimeFrom: /^from:/im.test(mimeHeaders),
    hasReplyMessageId: Boolean(body.replyToEmail?.messageId),
    hasThreadId: Boolean(body.replyToEmail?.threadId),
    hasInReplyTo: /^in-reply-to:/im.test(mimeHeaders),
    mimeBytes: mime.length,
    attachmentCount: body.attachments?.length ?? 0,
  };
}
