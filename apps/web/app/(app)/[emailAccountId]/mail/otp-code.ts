import type { ListThread } from "./types";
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
  previewMessage?: ListThread["previewMessage"];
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
  // Older summaries cannot tie the thread title or labels to the preview text.
  if (thread.previewMessage === null || thread.previewMessage?.isDraft)
    return null;
  const message = thread.previewMessage
    ? { ...thread.previewMessage, snippet: thread.snippet }
    : getLatestNonDraftMessage({
        messages: thread.messages,
        isDraft: (message) =>
          message.labelIds?.includes(GmailLabel.DRAFT) ?? false,
        getTimestamp: getMessageTimestamp,
      });
  if (!message || !isOtpMessage(message, userLabels)) return null;
  return extractOtpCode([message.subject, decodeSnippet(message.snippet)]);
}

/** Keep sign-in conversations visible even when a later message has no code. */
export function isOtpThread(thread: OtpThread, userLabels: EmailLabels) {
  if (
    thread.previewMessage &&
    !thread.previewMessage.isDraft &&
    isOtpMessage(thread.previewMessage, userLabels)
  )
    return true;
  return thread.messages.some(
    (message) =>
      !message.labelIds?.includes(GmailLabel.DRAFT) &&
      isOtpMessage(message, userLabels),
  );
}

function isOtpMessage(
  message: Pick<OtpThread["messages"][number], "subject" | "labelIds">,
  userLabels: EmailLabels,
) {
  // Read labels directly: display helpers drop ones hidden from the list,
  // and the OTP label still marks a sign-in email when hidden.
  return (
    message.labelIds?.some((idOrName) => {
      const name = userLabels[idOrName]?.name ?? idOrName;
      return name.toLowerCase() === OTP_LABEL;
    }) || isOtpSubject(message.subject)
  );
}
