import {
  isSameCalendarInvitation,
  normalizeCalendarInvitationContent,
} from "@/utils/calendar/invitations/content";
import prisma from "@/utils/prisma";
import { createCalendarEventProvider } from "@/utils/calendar/event-provider";
import { CALENDAR_INVITATION_LIMITS } from "@/utils/calendar/invitations/constants";
import {
  parseCalendarInvitation,
  createCalendarReply,
  type CalendarInvitation,
  type InvitationResponse,
} from "@/utils/calendar/invitations/parser";
import {
  isGoogleProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";
import {
  getCalendarAttachments,
  isCalendarInvitationMessage,
} from "@/utils/calendar/invitations/detection";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
import {
  claimInvitationReply,
  recordInvitationReply,
} from "@/utils/redis/calendar-invitation-reply";
import { extractEmailAddress } from "@/utils/email";

type InvitationContext = {
  emailAccountId: string;
  email: string;
  emailProvider: EmailProvider;
  messageId: string;
  logger: Logger;
};

export async function getCalendarInvitation({
  emailAccountId,
  email,
  emailProvider,
  messageId,
  logger,
}: InvitationContext) {
  const parsed = await getInvitationFromMessage(
    emailProvider,
    messageId,
    email,
  );
  if (!parsed) return { invitation: null };
  const { invitation, calendarEventId } = parsed;
  const match = await findInvitationEvent({
    emailAccountId,
    invitation,
    calendarEventId,
    logger,
  });
  return {
    invitation: {
      title: invitation.title,
      organizer: invitation.organizer,
      recurring: invitation.recurring,
      start: invitation.start,
      end: invitation.end,
      allDay: invitation.allDay,
      location: invitation.location,
      conferenceUrl: invitation.conferenceUrl,
      response: match?.event.response ?? null,
      calendarSynced: !!match,
    },
  };
}

export async function respondToCalendarInvitation({
  emailAccountId,
  email,
  emailProvider,
  messageId,
  response,
  logger,
  confirmOrganizer,
}: InvitationContext & {
  response: InvitationResponse;
  /** When set, an emailed reply to an organiser other than the email's
   * sender is refused until that organiser's address is given here. The
   * app shows the organiser before its button is pressed; an MCP client may
   * act on an invitation the owner never saw. */
  confirmOrganizer?: { organizer?: string };
}) {
  const parsed = await getInvitationFromMessage(
    emailProvider,
    messageId,
    email,
  );
  if (!parsed)
    throw new SafeError(
      "This email does not contain an invitation you can respond to.",
    );
  const { invitation, calendarEventId, headers } = parsed;
  const match = await findInvitationEvent({
    emailAccountId,
    invitation,
    calendarEventId,
    logger,
  });
  if (match) {
    await match.provider.respondToInvitation(
      match.event.id,
      invitation,
      response,
    );
    // The calendar told the organiser, so an answer emailed before must not
    // count as the latest if the calendar is later disconnected.
    await recordInvitationReply(
      { emailAccountId, messageId, response },
      logger,
    );
    return { response, calendarSynced: true };
  }
  // The invitation names its own organiser, so anyone who can mail the owner
  // can pick where the reply goes. One that differs from the sender needs the
  // address confirmed before the mailbox emails it.
  if (confirmOrganizer) {
    const sender = extractEmailAddress(headers.from).toLowerCase();
    if (
      sender !== invitation.organizer &&
      confirmOrganizer.organizer?.trim().toLowerCase() !== invitation.organizer
    )
      throw new SafeError(
        `The invitation names ${invitation.organizer} as organiser, but the email came from ${sender || "an unknown sender"}. The reply would be emailed to ${invitation.organizer}. Confirm that address with the user, then call again with organizer set to it.`,
      );
  }
  // The emailed reply records nothing in the mailbox, so a retried call would
  // send the organiser the same answer twice without this claim.
  const claim = await claimInvitationReply(
    { emailAccountId, messageId, response },
    logger,
  );
  if (claim.status === "sent")
    return { response, calendarSynced: false, alreadySent: true };
  // Only a finished send counts as sent: the one under way may still fail.
  if (claim.status === "pending")
    throw new SafeError(
      "This answer is being emailed to the organiser by another request. Try again in a few minutes.",
    );
  try {
    await emailProvider.sendEmail({
      to: invitation.organizer,
      subject: `Re: ${invitation.title}`,
      messageText: `Invitation response: ${response}.`,
      attachments: [
        {
          filename: "reply.ics",
          content: createCalendarReply(invitation, response),
          contentType: "text/calendar; method=REPLY; charset=UTF-8",
        },
      ],
    });
  } catch (error) {
    await claim.release();
    throw error;
  }
  await claim.markSent();
  return { response, calendarSynced: false };
}

async function getInvitationFromMessage(
  emailProvider: EmailProvider,
  messageId: string,
  email: string,
) {
  const message = await emailProvider.getMessage(messageId, {
    includeCalendarContent: true,
  });
  if (!isCalendarInvitationMessage(message)) return null;
  const attachments = getCalendarAttachments(message);
  if (
    attachments.some(
      (attachment) => attachment.size > CALENDAR_INVITATION_LIMITS.content,
    )
  )
    return null;

  let content = message.calendarContent || undefined;
  if (content && content.length > CALENDAR_INVITATION_LIMITS.content)
    return null;
  for (const metadata of attachments) {
    const attachment = await emailProvider.getAttachment(
      messageId,
      metadata.attachmentId,
    );
    if (
      attachment.size > CALENDAR_INVITATION_LIMITS.content ||
      attachment.data.length > CALENDAR_INVITATION_LIMITS.encoded
    )
      return null;
    const decoded = Buffer.from(attachment.data, "base64").toString("utf8");
    if (decoded.length > CALENDAR_INVITATION_LIMITS.content) return null;
    // Calendar emails can include both a MIME alternative and a downloadable copy.
    if (content !== undefined && !isSameCalendarInvitation(content, decoded))
      return null;
    content ??= decoded;
  }
  if (!content) return null;
  const invitation = parseCalendarInvitation(
    normalizeCalendarInvitationContent(content),
    email,
  );
  return invitation
    ? {
        invitation,
        calendarEventId: message.calendarEventId,
        headers: message.headers,
      }
    : null;
}

async function findInvitationEvent({
  emailAccountId,
  invitation,
  calendarEventId,
  logger,
}: {
  emailAccountId: string;
  invitation: CalendarInvitation;
  calendarEventId?: string;
  logger: Logger;
}) {
  const connections = await prisma.calendarConnection.findMany({
    where: {
      emailAccountId,
      isConnected: true,
      email: { equals: invitation.attendee, mode: "insensitive" },
    },
  });
  const matches = [];
  for (const connection of connections) {
    if (!connection.refreshToken) continue;
    if (
      !isGoogleProvider(connection.provider) &&
      !isMicrosoftProvider(connection.provider)
    )
      continue;
    const provider = createCalendarEventProvider({
      connection,
      emailAccountId,
      logger,
    });
    const event = await provider.findInvitationEvent(
      invitation,
      calendarEventId,
    );
    if (event) matches.push({ provider, event });
  }
  if (matches.length > 1)
    throw new SafeError(
      "This invitation matches multiple calendars. Please respond from your calendar.",
    );
  return matches[0] ?? null;
}
