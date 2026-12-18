import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { scheduleEmailBody } from "@/utils/actions/scheduled-email.validation";
import {
  CANCELLED_BY_REPLY_VISIBLE_MS,
  listUpcomingScheduledEmails,
  processScheduledEmail,
  scheduleEmail,
} from "@/utils/scheduled-email/service";

export type ScheduledEmailsResponse = Awaited<ReturnType<typeof getThreadData>>;
export type UpcomingScheduledEmailsResponse = Awaited<
  ReturnType<typeof listUpcomingScheduledEmails>
>;

export type ScheduleEmailResponse = { id: string };

export const GET = withEmailAccount(async (request) => {
  const threadId = request.nextUrl.searchParams.get("threadId");
  const { emailAccountId } = request.auth;
  return NextResponse.json(
    threadId
      ? await getThreadData(emailAccountId, threadId)
      : await listUpcomingScheduledEmails(emailAccountId),
  );
});

/**
 * REST equivalent of `scheduleEmailAction`. A null `sendAt` sends now,
 * matching the action, so clients share that send path.
 */
export const POST = withEmailAccount(
  "user/scheduled-emails",
  async (request) => {
    const body = scheduleEmailBody.parse(await request.json());
    const row = await scheduleEmail(request.auth.emailAccountId, body);
    if (!body.sendAt) await processScheduledEmail(row.id, request.logger);
    return NextResponse.json({ id: row.id } satisfies ScheduleEmailResponse);
  },
);

async function getThreadData(emailAccountId: string, threadId: string) {
  const scheduledEmails = await prisma.scheduledEmail.findMany({
    where: {
      emailAccountId,
      threadId,
      heldForUndo: false,
      AND: [
        {
          // A send a recipient's reply called off stays visible, so the
          // thread says why it did not go out.
          OR: [
            { status: { not: "CANCELLED" } },
            {
              cancelledByReplyAt: {
                gte: new Date(Date.now() - CANCELLED_BY_REPLY_VISIBLE_MS),
              },
            },
          ],
        },
        {
          OR: [
            { status: { not: "SENT" } },
            { reminderStatus: { in: ["PENDING", "PROCESSING"] } },
            { sentAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
          ],
        },
      ],
    },
    select: {
      id: true,
      status: true,
      sendAt: true,
      remindAt: true,
      reminderStatus: true,
      sentAt: true,
      error: true,
      draftMessageIds: true,
      cancelOnReply: true,
      cancelledByReplyAt: true,
    },
    orderBy: { createdAt: "desc" },
  });
  return { scheduledEmails };
}
