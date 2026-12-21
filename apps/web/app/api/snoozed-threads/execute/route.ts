import { z } from "zod";
import { SnoozedThreadStatus } from "@/generated/prisma/enums";
import { withError } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { withQstashOrInternal } from "@/utils/qstash";
import { processSnoozedThread } from "@/utils/snooze/process-due";

export const maxDuration = 300;

const bodySchema = z.object({ snoozedThreadId: z.string().min(1) });

export const POST = withError(
  "snoozed-threads/execute",
  withQstashOrInternal(async (request) => {
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) {
      return new Response("Invalid payload structure", { status: 400 });
    }

    const snoozedThread = await prisma.snoozedThread.findUnique({
      where: { id: parsed.data.snoozedThreadId },
      include: { emailAccount: { include: { account: true } } },
    });
    if (!snoozedThread) {
      return new Response("Snoozed thread not found", { status: 404 });
    }
    if (
      snoozedThread.status !== SnoozedThreadStatus.PENDING &&
      snoozedThread.status !== SnoozedThreadStatus.EXECUTING
    ) {
      return new Response("Snoozed thread is no longer active", {
        status: 200,
      });
    }
    if (
      snoozedThread.status === SnoozedThreadStatus.PENDING &&
      !snoozedThread.scheduledFor
    ) {
      // Someday reminders have no wake-up time and never return by themselves.
      return new Response("Snoozed thread has no wake-up time", {
        status: 200,
      });
    }
    if (
      snoozedThread.status === SnoozedThreadStatus.PENDING &&
      snoozedThread.scheduledFor &&
      snoozedThread.scheduledFor.getTime() > Date.now()
    ) {
      return new Response("Snoozed thread retry is scheduled", { status: 200 });
    }

    const result = await processSnoozedThread(snoozedThread, request.logger);
    if (result.status === "skipped") {
      return new Response("Snoozed thread is already being processed", {
        status: 503,
      });
    }
    if (result.status === "failed") {
      return new Response("Failed to restore snoozed thread", { status: 500 });
    }

    return new Response("Snoozed thread restored", { status: 200 });
  }),
);
