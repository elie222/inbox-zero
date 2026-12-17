import type { EmailLabels } from "@/providers/email-label-types";
import { SystemType } from "@/generated/prisma/enums";
import { getLatestNonDraftMessage } from "@/utils/email/latest-message";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import { decodeSnippet } from "@/utils/gmail/decode";
import { GmailLabel } from "@/utils/gmail/label";
import { extractOtpCode, isOtpSubject } from "@inboxzero/mail-core/otp";
import { getRuleLabel } from "@/utils/rule/consts";

const OTP_LABEL = getRuleLabel(SystemType.OTP).toLowerCase();

type OtpThread = {
  hasDraft?: boolean;
  snippet: string;
  messages: {
    subject: string;
    snippet: string;
    labelIds?: string[];
    internalDate?: string | null;
    date: string;
  }[];
};

export function getThreadOtpCode(
  thread: OtpThread,
  userLabels: EmailLabels,
): string | null {
  const message = getLatestOtpMessage(thread, userLabels);
  return message
    ? extractOtpCode([message.subject, decodeSnippet(message.snippet)])
    : null;
}

/** A sign-in email, whether or not a code could be read out of it. */
export function isOtpThread(thread: OtpThread, userLabels: EmailLabels) {
  return getLatestOtpMessage(thread, userLabels) !== null;
}

function getLatestOtpMessage(thread: OtpThread, userLabels: EmailLabels) {
  // A summary shares one preview across messages, so it may contain draft text.
  if (thread.hasDraft) return null;
  const message = getLatestNonDraftMessage({
    messages: thread.messages,
    isDraft: (message) => message.labelIds?.includes(GmailLabel.DRAFT) ?? false,
    getTimestamp: getMessageTimestamp,
  });
  if (!message) return null;

  // Read labels directly: display helpers drop ones hidden from the list,
  // and the OTP label still marks a sign-in email when hidden.
  const isOtp =
    message.labelIds?.some((idOrName) => {
      const name = userLabels[idOrName]?.name ?? idOrName;
      return name.toLowerCase() === OTP_LABEL;
    }) || isOtpSubject(message.subject);
  return isOtp ? message : null;
}
